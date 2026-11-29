const bedrock = require('bedrock-protocol');
const { Server: BedrockServer } = require('bedrock-protocol/src/server');
const { CURRENT_VERSION } = require('bedrock-protocol/src/options');
const { LoginPhase } = require('bedrock-protocol/src/auth/loginState');
const { createNetherNetHttpTransportClass } = require('./nethernet/httpTransport');
const {
  getAllServers, addServer, getServerById, updateServer, deleteServer, updateServerStatus,
  getAllLocalServers, addLocalServer, getLocalServerById,
  updateLocalServerEstado, updateLocalServerContainerId, deleteLocalServer,
} = require('../database/sqliteConfig');
const dummyPackets = require('./dummyPackets');
const {
  sanitizeName, findAvailablePort, createBedrockServer,
  waitForContainerReady, stopBedrockServer, removeBedrockServer,
  MAX_SERVERS,
} = require('./docker/dockerManager');
const { startBackupScheduler } = require('./docker/backupManager');

// IDs de formularios — servidores remotos
const MAIN_MENU_ID = 1000;
const ADD_SERVER_ID = 1001;
const DIRECT_CONNECT_ID = 1002;
const MANAGE_MENU_ID = 1003;
const EDIT_SELECT_ID = 1004;
const EDIT_SERVER_ID = 1005;
const DELETE_SELECT_ID = 1006;
const DELETE_CONFIRM_ID = 1007;

// IDs de formularios — servidores locales Docker
const LOCAL_MENU_ID          = 1008; // Lista de mundos locales
const CREATE_LOCAL_ID        = 1009; // Formulario de creación
const CREATE_LOCAL_WAIT_ID   = 1010; // Modal "espera..."
const MANAGE_LOCAL_ID        = 1011; // Gestionar servidor específico
const DELETE_LOCAL_CONFIRM_ID= 1012; // Confirmar eliminación

// ─── FORMULARIOS DE UI ───────────────────────────────────────────────────────

/**
 * Devuelve la IP pública/local del host para usarla en los transfer packets.
 * Primero revisa HOST_IP, luego detecta la interfaz de red activa.
 */
function getHostIp() {
  if (process.env.HOST_IP) return process.env.HOST_IP;
  const os = require('node:os');
  const interfaces = os.networkInterfaces();
  for (const ifaces of Object.values(interfaces)) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

function sendMainMenu(client) {
  // Servidores locales activos o iniciando → aparecen PRIMERO
  const localActive = getAllLocalServers().filter(s => s.estado === 'activo' || s.estado === 'iniciando');
  // Servidores remotos online → aparecen después
  const onlineRemote = getAllServers().filter(s => s.online_status === 1);

  const buttons = [
    { text: "Conexi\u00f3n Directa\n(Escribir IP)" },
    { text: "Administrar Servidores\n\u2699\uFE0F Agregar, Editar, Eliminar" },
  ];

  // 🏠 Locales primero
  for (const s of localActive) {
    const emoji = s.estado === 'activo' ? '\uD83D\uDFE2' : '\u23F3'; // 🟢 ó ⏳
    buttons.push({ text: `${emoji} ${s.name}\n\uD83C\uDFE0 Servidor Local` });
  }

  // 🌐 Remotos después
  for (const s of onlineRemote) {
    buttons.push({ text: `${s.name}\n\u25CF ${s.players_online} Jugadores` });
  }

  // Lista unificada para el handler: type='local' | 'remote'
  client._menuItems = [
    ...localActive.map(s => ({ type: 'local', ...s })),
    ...onlineRemote.map(s => ({ type: 'remote', ...s })),
  ];

  client.write('modal_form_request', {
    form_id: MAIN_MENU_ID,
    data: JSON.stringify({
      type: 'form',
      title: 'BedrockGateway',
      content: 'Selecciona una opci\u00f3n o un servidor:',
      buttons,
    }),
  });
}

function sendManageMenu(client) {
  const formPayload = {
    type: 'form',
    title: 'Administrar Servidores',
    content: 'Selecciona una acción:',
    buttons: [
      { text: "\u2795 Agregar Servidor" },
      { text: "\u270F\uFE0F Editar Servidor" },
      { text: "\u2716 Eliminar Servidor" },
      { text: "\uD83C\uDF0D Servidores Locales (Docker)" },
      { text: "\u2B05\uFE0F Volver al Men\u00FA" }
    ],
  };

  client.write('modal_form_request', {
    form_id: MANAGE_MENU_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendAddServerForm(client) {
  const formPayload = {
    type: 'custom_form',
    title: 'Añadir Servidor',
    content: [
      { type: 'input', text: 'Nombre del Servidor', placeholder: 'Mi Servidor', default: '' },
      { type: 'input', text: 'Dirección IP', placeholder: 'play.ejemplo.com', default: '' },
      { type: 'input', text: 'Puerto', placeholder: '19132', default: '19132' }
    ]
  };

  client.write('modal_form_request', {
    form_id: ADD_SERVER_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendDirectConnectForm(client) {
  const formPayload = {
    type: 'custom_form',
    title: 'Conexión Directa',
    content: [
      { type: 'input', text: 'Dirección IP', placeholder: 'play.ejemplo.com', default: '' },
      { type: 'input', text: 'Puerto', placeholder: '19132', default: '19132' }
    ]
  };

  client.write('modal_form_request', {
    form_id: DIRECT_CONNECT_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendEditSelectForm(client) {
  const servers = getAllServers();

  if (servers.length === 0) {
    sendManageMenu(client);
    return;
  }

  // Guardamos la lista completa para mapear el índice después
  client._allServersForManage = servers;

  const serverNames = servers.map(s => {
    const status = s.online_status === 1 ? '\u25CF' : '\u25CB'; // ● online, ○ offline (BMP-safe)
    return `${status} ${s.name} (${s.target_ip})`;
  });

  const formPayload = {
    type: 'custom_form',
    title: 'Editar Servidor',
    content: [
      { type: 'dropdown', text: 'Selecciona un servidor para editar:', options: serverNames, default: 0 }
    ]
  };

  client.write('modal_form_request', {
    form_id: EDIT_SELECT_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendEditServerForm(client, server) {
  // Guardamos el ID del servidor que estamos editando
  client._editingServerId = server.id;

  const formPayload = {
    type: 'custom_form',
    title: `Editando: ${server.name}`,
    content: [
      { type: 'input', text: 'Nombre del Servidor', placeholder: 'Mi Servidor', default: server.name },
      { type: 'input', text: 'Dirección IP', placeholder: 'play.ejemplo.com', default: server.target_ip },
      { type: 'input', text: 'Puerto', placeholder: '19132', default: String(server.target_port) }
    ]
  };

  client.write('modal_form_request', {
    form_id: EDIT_SERVER_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendDeleteSelectForm(client) {
  const servers = getAllServers();

  if (servers.length === 0) {
    sendManageMenu(client);
    return;
  }

  // Guardamos la lista completa para mapear el índice después
  client._allServersForManage = servers;

  const serverNames = servers.map(s => {
    const status = s.online_status === 1 ? '\u25CF' : '\u25CB'; // ● online, ○ offline (BMP-safe)
    return `${status} ${s.name} (${s.target_ip})`;
  });

  const formPayload = {
    type: 'custom_form',
    title: 'Eliminar Servidor',
    content: [
      { type: 'dropdown', text: 'Selecciona un servidor para eliminar:', options: serverNames, default: 0 }
    ]
  };

  client.write('modal_form_request', {
    form_id: DELETE_SELECT_ID,
    data: JSON.stringify(formPayload),
  });
}

function sendDeleteConfirmForm(client, server) {
  // Guardamos el ID del servidor que vamos a eliminar
  client._deletingServerId = server.id;

  const formPayload = {
    type: 'modal',
    title: 'Confirmar Eliminación',
    content: `¿Estás seguro de que quieres eliminar "${server.name}"?\n\nIP: ${server.target_ip}:${server.target_port}\n\nEsta acción no se puede deshacer.`,
    button1: 'Sí, Eliminar',
    button2: 'Cancelar'
  };

  client.write('modal_form_request', {
    form_id: DELETE_CONFIRM_ID,
    data: JSON.stringify(formPayload),
  });
}

// ─── FORMULARIOS: SERVIDORES LOCALES DOCKER ──────────────────────────────────

/**
 * Muestra el menú de servidores locales con sus estados actuales.
 */
function sendLocalMenu(client) {
  const servers = getAllLocalServers();
  client._localServers = servers;

  const estadoEmoji = { iniciando: '\u23F3', activo: '\u25CF', detenido: '\u25CB' };
  const gamemodeLabel = { survival: 'Supervivencia', creative: 'Creativo' };

  const totalUsed = servers.length; // todos los registros, activos y detenidos
  const buttons = [
    { text: `\u2728 Crear Nuevo Servidor\n(Slots libres: ${MAX_SERVERS - totalUsed}/${MAX_SERVERS})` },
  ];

  for (const s of servers) {
    const emoji = estadoEmoji[s.estado] || '?';
    const mode = gamemodeLabel[s.gamemode] || s.gamemode;
    buttons.push({ text: `${emoji} ${s.name}\n${mode} \u2022 Puerto ${s.puerto}` });
  }

  buttons.push({ text: '\u2B05\uFE0F Volver' });

  client.write('modal_form_request', {
    form_id: LOCAL_MENU_ID,
    data: JSON.stringify({
      type: 'form',
      title: '\uD83C\uDF0D Servidores Locales',
      content: 'Tus mundos creados en este servidor:',
      buttons,
    }),
  });
}

/**
 * Formulario de creación de nuevo servidor local.
 */
function sendCreateLocalServerForm(client) {
  const totalCount = getAllLocalServers().length; // total de slots usados (activos + detenidos)

  if (totalCount >= MAX_SERVERS) {
    client.write('modal_form_request', {
      form_id: LOCAL_MENU_ID,
      data: JSON.stringify({
        type: 'modal',
        title: 'L\u00edmite alcanzado',
        content: `Ya tienes ${MAX_SERVERS} servidores activos.\nDetén alguno antes de crear uno nuevo.`,
        button1: 'Entendido',
        button2: '',
      }),
    });
    return;
  }

  client.write('modal_form_request', {
    form_id: CREATE_LOCAL_ID,
    data: JSON.stringify({
      type: 'custom_form',
      title: '\u2728 Crear Servidor Local',
      content: [
        { type: 'input',    text: 'Nombre del Mundo', placeholder: 'Mi Aventura', default: '' },
        { type: 'dropdown', text: 'Modo de Juego', options: ['Supervivencia', 'Creativo'], default: 0 },
      ],
    }),
  });
}

/**
 * Modal informativo mientras el contenedor arranca (no bloquea).
 */
function sendCreateLocalWaitModal(client, nombre, puerto) {
  client.write('modal_form_request', {
    form_id: CREATE_LOCAL_WAIT_ID,
    data: JSON.stringify({
      type: 'modal',
      title: '\u23F3 Creando Servidor...',
      content: `"${nombre}" se est\u00e1 iniciando.\n\nSer\u00e1s transferido autom\u00e1ticamente cuando est\u00e9 listo (~30 seg).\nPuerto asignado: ${puerto}`,
      button1: 'OK, esperar\u00e9',
      button2: '',
    }),
  });
}

/**
 * Menú de gestión de un servidor local específico (Detener / Eliminar).
 */
function sendManageLocalServerForm(client, serverSnapshot) {
  // Refrescar siempre desde la BD para tener container_id y estado actualizados
  const server = getLocalServerById(serverSnapshot.id) || serverSnapshot;
  client._managingLocalServer = server;

  const estadoTexto = { iniciando: '\u23F3 Iniciando', activo: '\u25CF Activo', detenido: '\u25CB Detenido' };
  const gamemodeLabel = { survival: 'Supervivencia', creative: 'Creativo' };

  client.write('modal_form_request', {
    form_id: MANAGE_LOCAL_ID,
    data: JSON.stringify({
      type: 'form',
      title: server.name,
      content: `Estado: ${estadoTexto[server.estado] || server.estado}\nModo: ${gamemodeLabel[server.gamemode] || server.gamemode}\nPuerto: ${server.puerto}`,
      buttons: [
        { text: '\u25BA Conectar al Servidor' },
        { text: '\u23F9 Detener Servidor' },
        { text: '\uD83D\uDDD1 Eliminar Servidor (mantiene mundo)' },
        { text: '\u2B05\uFE0F Volver' },
      ],
    }),
  });
}

/**
 * Confirmación antes de eliminar un servidor local.
 */
function sendDeleteLocalConfirmForm(client, server) {
  client._deletingLocalServer = server;

  client.write('modal_form_request', {
    form_id: DELETE_LOCAL_CONFIRM_ID,
    data: JSON.stringify({
      type: 'modal',
      title: 'Confirmar Eliminaci\u00f3n',
      content: `\u00bfEliminar el servidor "${server.name}"?\n\nEl contenedor Docker ser\u00e1 borrado.\nTu mundo en disco se CONSERVA para futuros usos.`,
      button1: 'S\u00ed, Eliminar',
      button2: 'Cancelar',
    }),
  });
}

// ─── TAREA DE PINGS EN SEGUNDO PLANO ─────────────────────────────────────────

function startBackgroundPings() {
  const PING_INTERVAL = 60000; // 1 minuto

  setInterval(async () => {
    const servers = getAllServers();
    for (const server of servers) {
      try {
        const result = await bedrock.ping({ host: server.target_ip, port: server.target_port, timeout: 3000 });
        updateServerStatus(server.id, 1, result.playersOnline);
      } catch {
        // Ignored: server ping failed or timed out, mark as offline
        updateServerStatus(server.id, 0, 0);
      }
    }
  }, PING_INTERVAL);

  // Ejecutar el primer ping inmediatamente (fuera del setInterval)
  setTimeout(async () => {
    const servers = getAllServers();
    for (const server of servers) {
      try {
        const result = await bedrock.ping({ host: server.target_ip, port: server.target_port, timeout: 3000 });
        updateServerStatus(server.id, 1, result.playersOnline);
      } catch {
        // Ignored: initial ping failed or timed out, mark as offline
        updateServerStatus(server.id, 0, 0);
      }
    }
  }, 1000);
}

// ─── LOGIN DIRECTO (ESTILO BEDROCKCONNECT / NETHERNET 26.60+) ───────────────

/**
 * Decodifica el payload JSON de un JWT compacto sin requerir red externa.
 *
 * @param {string} token
 * @returns {object|null}
 */
function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
  } catch {
    // Ignored: malformed JWT payload
    return null;
  }
}

/**
 * Extrae la identidad del jugador y datos del cliente (skin/GameVersion) desde un
 * paquete `login` de Bedrock (soporta tanto OIDC `Token` 1.26.10+ como `Certificate`/`chain` legacy).
 *
 * @param {object} packet
 */
function extractLoginData(packet) {
  const params = packet?.data?.params || {};
  const tokens = params.tokens || {};
  let userData = {};

  try {
    const envelope = typeof tokens.identity === 'string' ? JSON.parse(tokens.identity) : {};
    if (envelope.Token) {
      const payload = decodeJwtPayload(envelope.Token);
      if (payload) userData = { ...userData, ...payload };
    }
    let chain = [];
    if (typeof envelope.Certificate === 'string') {
      const cert = JSON.parse(envelope.Certificate);
      if (Array.isArray(cert.chain)) chain = cert.chain;
    } else if (Array.isArray(envelope.chain)) {
      chain = envelope.chain;
    }
    for (const token of chain) {
      const payload = decodeJwtPayload(token);
      if (payload) userData = { ...userData, ...payload, ...(payload.extraData || {}) };
    }
  } catch {
    // Ignored: malformed login identity envelope
  }

  const skinData = decodeJwtPayload(tokens.client) || {};
  const displayName = userData.xname || userData.displayName || skinData.ThirdPartyName || 'Jugador';
  const uuid = userData.leguuid || userData.identity || '00000000-0000-0000-0000-000000000000';
  const xuid = String(userData.xid || userData.XUID || userData.xuid || '0');

  return {
    protocolVersion: params.protocol_version,
    userData: { ...userData, displayName, identity: uuid, XUID: xuid },
    skinData,
    profile: { name: displayName, uuid, xuid },
  };
}

/**
 * Instala el manejo directo de login (estilo BedrockConnect) en el cliente de `bedrock-protocol`.
 * En NetherNet (26.60+), DTLS ya cifra el canal de datos, por lo que el servidor salta
 * `server_to_client_handshake` y envía directamente `play_status(login_success)` + `set_entity_motion`.
 *
 * @param {object} client
 */
function installDirectLoginHandler(client) {
  client.onLogin = async (packet) => {
    try {
      client.loginState.transition(LoginPhase.VerifyingLogin);
      const { protocolVersion, userData, skinData, profile } = extractLoginData(packet);

      if (protocolVersion && !client.handleClientProtocolVersion(protocolVersion)) {
        client.loginState.reject();
        return;
      }

      client.userData = userData;
      client.skinData = skinData;
      client.profile = profile;
      client.version = protocolVersion;

      // Avanza la máquina de estados interna de bedrock-protocol hasta Complete
      client.loginState.transition(LoginPhase.AwaitingClientHandshake);
      client.loginState.transition(LoginPhase.Complete);

      client.status = 3; // ClientStatus.Initializing
      console.log(`[PROXY] 🛡️ Login directo aceptado para "${profile.name}" (protocolo ${protocolVersion}) — enviando login_success`);
      client.write('play_status', { status: 'login_success' });
      try {
        client.write('set_entity_motion', {
          runtime_entity_id: 1n,
          velocity: { x: 0, y: 0, z: 0 },
          tick: 0n,
        });
      } catch {
        // Ignored: set_entity_motion is optional on older protocol variants
      }
      client.emit('login', { user: userData });
      client.emit('join');
    } catch (error) {
      console.error('[PROXY] ❌ Error procesando login:', error.message || error);
      client.rejectLogin(error);
    }
  };
}

// ─── SERVIDOR PROXY ──────────────────────────────────────────────────────────

/**
 * Crea una instancia del servidor Bedrock usando transporte NetherNet HTTP Signaling
 * (TCP /v1/join + WebRTC UDP) compatible con Minecraft Bedrock 1.26.60+ (protocolo 2225).
 */
function createNetherNetProxyServer({ host, port, publicIp, udpPorts, identityKeyPath, driver, acceptTimeoutMs, debugLogs } = {}) {
  const server = new BedrockServer({
    host: host || '0.0.0.0',
    port: port ?? 19132,
    offline: true,
    transport: 'nethernet',
    version: CURRENT_VERSION,
    motd: {
      motd: 'BedrockGateway',
      levelId: 'BedrockGateway',
    },
    maxPlayers: 10,
  });

  server.transportServer = createNetherNetHttpTransportClass({
    publicIp,
    udpPorts,
    identityKeyPath,
    driver,
    acceptTimeoutMs,
    debugLogs,
  });

  attachClientHandlers(server);
  return server;
}

function startProxy(host, port) {
  const netMode = (process.env.NET_MODE || 'nethernet').toLowerCase();
  const hostIp = getHostIp();
  const servers = [];

  if (netMode === 'nethernet' || netMode === 'both') {
    const udpPorts = process.env.NETHERNET_UDP_PORTS
      || (netMode === 'both' ? '19135' : String(port));
    const nnServer = createNetherNetProxyServer({
      host,
      port,
      publicIp: hostIp,
      udpPorts,
    });
    nnServer.listen()
      .then(() => {
        console.log(`[PROXY] ✅ Bedrock Proxy (NetherNet ${CURRENT_VERSION}) activo en puerto ${port}/tcp + ${udpPorts}/udp`);
      })
      .catch((error) => {
        console.error('[PROXY] ❌ Error iniciando servidor NetherNet:', error);
      });
    servers.push(nnServer);
  }

  if (netMode === 'raknet' || netMode === 'both') {
    const rakServer = bedrock.createServer({
      host: host,
      port: port,
      offline: true, // Vital para no pedir verificación extra a Xbox Live
      version: CURRENT_VERSION,
      motd: {
        motd: 'BedrockGateway',
        levelId: 'BedrockGateway',
      },
      maxPlayers: 10,
    });
    attachClientHandlers(rakServer);
    console.log(`[PROXY] ✅ Bedrock Proxy (RakNet ${CURRENT_VERSION}) activo en puerto ${port}/udp`);
    servers.push(rakServer);
  }

  // Iniciar tarea de ping en segundo plano
  startBackgroundPings();

  // Iniciar scheduler de backups de mundos locales
  startBackupScheduler(getAllLocalServers);

  // Limpiar registros huérfanos de creaciones fallidas previas ('pending')
  const orphaned = getAllLocalServers().filter(s => s.container_id === 'pending');
  for (const s of orphaned) {
    deleteLocalServer(s.id);
    console.log(`[PROXY] \uD83E\uDDF9 Limpiando registro huérfano: "${s.name}" (puerto ${s.puerto})`);
  }

  return servers;
}

function attachClientHandlers(server) {
  server.on('connect', (client) => {
    const clientAddr = client.connection?.remoteAddress || client.address?.address || client.connection?.address || 'desconocido';
    console.log('🔥 CONEXIÓN RAW');
    console.log('[PROXY] Jugador conectado desde:', clientAddr);

    installDirectLoginHandler(client);

    client.on('error', (error) => {
      console.error('[PROXY] Error en cliente Bedrock:', error.message || error);
    });

    client.on('packet', (packet) => {
      if (packet.data?.name && packet.data.name !== 'network_stack_latency') {
        console.log(`[PROXY] 📦 Paquete del cliente: ${packet.data.name}`);
      }
    });

    client.on('close', (reason) => {
      console.log(`[PROXY] 🔌 Cliente desconectado. Motivo: ${reason || 'desconocido'}`);
    });

    client.on('join', () => {
      const clientProto = client.version;
      const clientGameVer = client.skinData?.GameVersion || client.userData?.GameVersion || 'desconocido';
      console.log(`[PROXY] 🎮 Cliente unido! ProtocolVersion: ${clientProto}, GameVersion: ${clientGameVer}`);

      // Adaptar el serializer si el protocolo del cliente coincide con una versión específica
      const { Versions } = require('bedrock-protocol/src/options');
      const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer');
      const protocolToVersion = {};
      for (const [ver, proto] of Object.entries(Versions)) {
        if (!protocolToVersion[proto]) protocolToVersion[proto] = ver;
      }

      const clientVer = protocolToVersion[clientProto];
      if (clientVer && clientVer !== server.options.version) {
        console.log(`[PROXY] 🔄 Adaptando serializer para versión del cliente: ${clientVer} (protocolo ${clientProto})`);
        try {
          client.serializer = createSerializer(clientVer);
          client.deserializer = createDeserializer(clientVer);
        } catch (e) {
          console.warn(`[PROXY] ⚠️ No se pudo adaptar serializer a ${clientVer}: ${e.message}`);
        }
      }

      console.log('[PROXY] Enviando resource_packs_info...');

      // Avanzamos el estado de carga
      client.write('resource_packs_info', {
        must_accept: false,
        has_addons: false,
        has_scripts: false,
        disable_vibrant_visuals: false,
        force_server_packs: false,
        behavior_packs: [],
        texture_packs: [],
        world_template: {
          uuid: '00000000-0000-0000-0000-000000000000',
          version: '*'
        }
      });

      client.on('resource_pack_client_response', (packet) => {
        if (packet.response_status === 'have_all_packs') {
          console.log('[PROXY] Cliente tiene los packs, enviando resource_pack_stack...');
          client.write('resource_pack_stack', {
            must_accept: false,
            behavior_packs: [],
            resource_packs: [],
            game_version: '*',
            experiments: [],
            experiments_previously_used: false,
            has_editor_packs: false
          });
        } else if (packet.response_status === 'completed') {
          console.log('[PROXY] Cliente completó carga de packs. Iniciando handshake de mundo BedrockConnect...');

          // 1. jigsaw_structure_data (requerido en 1.26.50+)
          try {
            client.write('jigsaw_structure_data', dummyPackets.jigsawStructureData);
          } catch (e) {
            console.log('[PROXY] (Opcional) jigsaw_structure_data:', e.message);
          }

          // 2. voxel_shapes (requerido en 1.26.50+)
          try {
            client.write('voxel_shapes', dummyPackets.voxelShapes);
          } catch (e) {
            console.log('[PROXY] (Opcional) voxel_shapes:', e.message);
          }

          // 3. start_game
          try {
            client.write('start_game', dummyPackets.startGame);
          } catch (e) {
            console.error('[PROXY] Error enviando start_game:', e.message);
          }

          // 4. item_registry (reemplazó a item_component en 1.26.x)
          try {
            client.write('item_registry', dummyPackets.itemRegistry);
          } catch (e) {
            console.log('[PROXY] (Opcional) item_registry:', e.message);
          }

          // 5. creative_content
          try {
            client.write('creative_content', dummyPackets.creativeContent);
          } catch (e) {
            console.error('[PROXY] Error enviando creative_content:', e.message);
          }

          // 6. 36 chunks vacíos alrededor de (0,0) (x: -3..2, z: -3..2)
          try {
            for (let x = -3; x < 3; x++) {
              for (let z = -3; z < 3; z++) {
                client.write('level_chunk', {
                  x: x,
                  z: z,
                  dimension: 0,
                  sub_chunk_count: 0,
                  highest_subchunk_count: undefined,
                  cache_enabled: false,
                  blobs: [],
                  payload: dummyPackets.emptyChunkPayload,
                });
              }
            }
          } catch (e) {
            console.error('[PROXY] Error enviando level_chunk:', e.message);
          }

          // 7. player_spawn inicial
          try {
            client.write('play_status', { status: 'player_spawn' });
          } catch (e) {
            console.error('[PROXY] Error enviando play_status:', e.message);
          }

          // 8. update_attributes para calibrar velocidad de movimiento del cliente
          try {
            client.write('update_attributes', {
              runtime_entity_id: 0,
              attributes: [
                {
                  name: 'minecraft:movement',
                  min: 0.0,
                  max: 1024.0,
                  current: 0.1,
                  default: 0.1,
                  modifiers: []
                }
              ],
              tick: 0
            });
          } catch (e) {
            console.log('[PROXY] (Opcional) update_attributes:', e.message);
          }

          console.log('[PROXY] Paquetes de inicialización enviados. Esperando cliente...');

          // Control seguro de apertura del menú principal
          let menuSent = false;
          const sendMenuSafe = (trigger) => {
            if (menuSent) return;
            menuSent = true;
            console.log(`[PROXY] 📋 Enviando menú principal (disparado por: ${trigger})...`);
            sendMainMenu(client);
          };

          client.on('set_local_player_as_initialized', () => {
            sendMenuSafe('set_local_player_as_initialized');
          });

          // Si el usuario agita la mano o interactúa, re-abre el menú si se perdió
          client.on('animate', (animPacket) => {
            if (animPacket.action_id === 'swing_arm' || animPacket.action_id === 1) {
              sendMenuSafe('animate-swing-arm');
            }
          });

          // Fallback: Si en 2500ms tras completed el cliente no emite set_local_player_as_initialized
          const fallbackTimer = setTimeout(() => {
            sendMenuSafe('fallback-timer');
          }, 2500);

          client.on('close', () => clearTimeout(fallbackTimer));
        }
      });

      // El cliente pide el radio de chunks que puede ver
      client.on('request_chunk_radius', (packet) => {
        console.log(`[PROXY] 📦 Cliente solicita chunk_radius: ${packet.chunk_radius}`);
        try {
          client.write('chunk_radius_update', { chunk_radius: packet.chunk_radius });
          client.write('play_status', { status: 'player_spawn' });
        } catch (e) {
          console.error('[PROXY] Error en request_chunk_radius:', e.message);
        }
      });

      // ─── HANDLER DE RESPUESTAS DE FORMULARIOS ──────────────────────────

      client.on('modal_form_response', async (packet) => {
        try {
          if (!packet.has_response_data) {
            // El usuario cerró el formulario (presionó B o la X)
            // Le volvemos a mandar el menú principal para que no se quede atrapado
            sendMainMenu(client);
            return;
          }

          const parsedData = JSON.parse(packet.data);

          // ── MENÚ PRINCIPAL ──
          if (packet.form_id === MAIN_MENU_ID) {
            const selectedIndex = Number(parsedData);

            if (selectedIndex === 0) {
              sendDirectConnectForm(client);
            } else if (selectedIndex === 1) {
              sendManageMenu(client);
            } else {
              const items = client._menuItems || [];
              const item  = items[selectedIndex - 2]; // -2 por los dos botones fijos

              if (item?.type === 'local') {
                const hostIp = getHostIp();
                console.log(`[PROXY] Transfer local "${item.name}" -> ${hostIp}:${item.puerto}`);
                client.write('transfer', { server_address: hostIp, port: item.puerto, reload_world: false });
              } else if (item?.type === 'remote') {
                console.log(`[PROXY] Transfer remoto "${item.name}" -> ${item.target_ip}:${item.target_port}`);
                client.write('transfer', { server_address: item.target_ip, port: Number(item.target_port), reload_world: false });
              }
            }

            // ── MENÚ ADMINISTRAR ──
          } else if (packet.form_id === MANAGE_MENU_ID) {
            const selectedIndex = Number(parsedData);

            if (selectedIndex === 0) {
              sendAddServerForm(client);       // Agregar
            } else if (selectedIndex === 1) {
              sendEditSelectForm(client);      // Editar
            } else if (selectedIndex === 2) {
              sendDeleteSelectForm(client);    // Eliminar
            } else if (selectedIndex === 3) {
              sendLocalMenu(client);           // Servidores Locales Docker
            } else {
              sendMainMenu(client);            // Volver
            }

            // ── AGREGAR SERVIDOR ──
          } else if (packet.form_id === ADD_SERVER_ID) {
            const name = parsedData[0] || 'Servidor Personalizado';
            const ip = parsedData[1];
            const port = Number(parsedData[2]) || 19132;

            if (!ip || ip.trim() === '') {
              sendManageMenu(client);
              return;
            }

            const result = addServer({ name, target_ip: ip, target_port: port });
            console.log(`[PROXY] Servidor añadido: ${name} (${ip}:${port})`);

            // Ping inmediato para que aparezca en el menú al instante
            if (result.changes > 0) {
              try {
                const pingResult = await bedrock.ping({ host: ip, port: port, timeout: 3000 });
                updateServerStatus(result.lastInsertRowid, 1, pingResult.playersOnline);
                console.log(`[PROXY] Ping exitoso a ${name}: ${pingResult.playersOnline} jugadores`);
              } catch {
                // Ignored: server did not respond to ping; mark as offline
                updateServerStatus(result.lastInsertRowid, 0, 0);
                console.log(`[PROXY] ${name} no respondió al ping (se añadió pero aparecerá offline)`);
              }
            }

            sendManageMenu(client);

            // ── CONEXIÓN DIRECTA ──
          } else if (packet.form_id === DIRECT_CONNECT_ID) {
            const ip = parsedData[0];
            const port = Number(parsedData[1]) || 19132;

            if (!ip || ip.trim() === '') {
              sendMainMenu(client);
              return;
            }

            console.log(`[PROXY] Conexión Directa a ${ip}:${port}`);
            client.write('transfer', {
              server_address: ip,
              port: port,
              reload_world: false
            });

            // ── EDITAR: SELECCIÓN DE SERVIDOR ──
          } else if (packet.form_id === EDIT_SELECT_ID) {
            const selectedIndex = parsedData[0]; // Índice del dropdown
            const servers = client._allServersForManage || [];

            if (selectedIndex >= 0 && selectedIndex < servers.length) {
              const server = servers[selectedIndex];
              sendEditServerForm(client, server);
            } else {
              sendManageMenu(client);
            }

            // ── EDITAR: FORMULARIO DE EDICIÓN ──
          } else if (packet.form_id === EDIT_SERVER_ID) {
            const serverId = client._editingServerId;
            const name = parsedData[0] || 'Servidor Personalizado';
            const ip = parsedData[1];
            const port = Number(parsedData[2]) || 19132;

            if (!ip || ip.trim() === '' || !serverId) {
              sendManageMenu(client);
              return;
            }

            updateServer(serverId, { name, target_ip: ip, target_port: port });
            console.log(`[PROXY] Servidor editado (ID ${serverId}): ${name} (${ip}:${port})`);

            // Re-ping para actualizar el estado del servidor editado
            try {
              const pingResult = await bedrock.ping({ host: ip, port: port, timeout: 3000 });
              updateServerStatus(serverId, 1, pingResult.playersOnline);
            } catch {
              // Ignored: server did not respond to ping; mark as offline
              updateServerStatus(serverId, 0, 0);
            }

            sendManageMenu(client);

            // ── ELIMINAR: SELECCIÓN DE SERVIDOR ──
          } else if (packet.form_id === DELETE_SELECT_ID) {
            const selectedIndex = parsedData[0]; // Índice del dropdown
            const servers = client._allServersForManage || [];

            if (selectedIndex >= 0 && selectedIndex < servers.length) {
              const server = servers[selectedIndex];
              sendDeleteConfirmForm(client, server);
            } else {
              sendManageMenu(client);
            }

            // ── ELIMINAR: CONFIRMACIÓN ──
          } else if (packet.form_id === DELETE_CONFIRM_ID) {
            const serverId = client._deletingServerId;

            // En formularios 'modal', parsedData es true (button1) o false (button2)
            if (parsedData === true && serverId) {
              const server = getServerById(serverId);
              deleteServer(serverId);
              console.log(`[PROXY] Servidor eliminado (ID ${serverId}): ${server?.name || 'desconocido'}`);
            }

            sendManageMenu(client);

            // ── MENÚ SERVIDORES LOCALES ──
          } else if (packet.form_id === LOCAL_MENU_ID) {
            const selectedIndex = Number(parsedData);
            const localServers = client._localServers || [];
            const lastIndex = localServers.length + 1; // botón "Volver"

            if (selectedIndex === 0) {
              sendCreateLocalServerForm(client);
            } else if (selectedIndex === lastIndex) {
              sendManageMenu(client);
            } else {
              const server = localServers[selectedIndex - 1];
              if (server) sendManageLocalServerForm(client, server);
              else sendLocalMenu(client);
            }

            // ── CREAR SERVIDOR LOCAL ──
          } else if (packet.form_id === CREATE_LOCAL_ID) {
            const nombre    = (parsedData[0] || 'Mi Mundo').trim() || 'Mi Mundo';
            const gamemodeIndex = Number(parsedData[1] ?? 0);
            const gamemode  = gamemodeIndex === 1 ? 'creative' : 'survival';
            const folderName = sanitizeName(nombre);

            const availablePort = findAvailablePort(getAllLocalServers);

            if (!availablePort) {
              sendLocalMenu(client);
              return;
            }

            // Insertar en DB con estado 'iniciando'
            const dbResult = addLocalServer({
              name: nombre,
              puerto: availablePort,
              container_id: 'pending',
              estado: 'iniciando',
              world_folder: folderName,
              gamemode,
            });
            const localServerId = dbResult.lastInsertRowid;

            // Informar al jugador que espere
            sendCreateLocalWaitModal(client, nombre, availablePort);

            // Closure para rastrear el containerId creado (necesario en el catch)
            let createdContainerId = null;

            // Lanzar el contenedor en background (NO bloquea el hilo principal)
            createBedrockServer({
              name: nombre,
              gamemode,
              puerto: availablePort,
              worldFolderName: folderName,
            })
              .then(containerId => {
                createdContainerId = containerId;
                updateLocalServerContainerId(localServerId, containerId);
                console.log(`[PROXY] Contenedor ${containerId.slice(0, 12)} iniciado. Esperando señal de listo...`);
                return waitForContainerReady(containerId).then(() => containerId);
              })
              .then(containerId => {
                updateLocalServerEstado(localServerId, 'activo');
                console.log(`[PROXY] ✅ Servidor "${nombre}" activo en puerto ${availablePort}. Transfiriendo...`);

                // Transferir al jugador al nuevo servidor
                const hostIp = getHostIp();
                try {
                  client.write('transfer', {
                    server_address: hostIp,
                    port: availablePort,
                    reload_world: false,
                  });
                } catch (writeErr) {
                  console.warn('[PROXY] Cliente ya desconectado; no se envió transfer:', writeErr.message);
                }
              })
              .catch(err => {
                console.error(`[PROXY] ❌ Error creando servidor "${nombre}":`, err.message);
                // Limpiar: borrar el registro de la BD Y el contenedor Docker si ya fue creado
                deleteLocalServer(localServerId);
                if (createdContainerId) {
                  removeBedrockServer(createdContainerId)
                    .catch(e => console.warn('[PROXY] No se pudo eliminar contenedor fallido:', e.message));
                }
                try {
                  client.write('modal_form_request', {
                    form_id: LOCAL_MENU_ID,
                    data: JSON.stringify({
                      type: 'modal',
                      title: '\u274C Error al crear servidor',
                      content: `No se pudo crear "${nombre}".\n\nError: ${err.message}\n\nEl slot se ha liberado. Puedes intentarlo de nuevo.`,
                      button1: 'Entendido',
                      button2: '',
                    }),
                  });
                } catch (_) { /* cliente ya desconectado */ }
              });

            // ── MODAL "ESPERA" — solo regresa al menú si el jugador presiona OK ──
          } else if (packet.form_id === CREATE_LOCAL_WAIT_ID) {
            // No hacer nada: el transfer llegará solo cuando el contenedor esté listo

            // ── GESTIONAR SERVIDOR LOCAL ──
          } else if (packet.form_id === MANAGE_LOCAL_ID) {
            const selectedIndex = Number(parsedData);
            const server = client._managingLocalServer;

            if (!server) { sendLocalMenu(client); return; }

            if (selectedIndex === 0) {
              // Conectar
              const hostIp = getHostIp();
              client.write('transfer', {
                server_address: hostIp,
                port: server.puerto,
                reload_world: false,
              });
            } else if (selectedIndex === 1) {
              // Detener — manejo graceful si el container_id es inválido o no existe
              const doStop = () => {
                updateLocalServerEstado(server.id, 'detenido');
                console.log(`[PROXY] \u23F9  Servidor "${server.name}" marcado como detenido.`);
                sendLocalMenu(client);
              };
              if (!server.container_id || server.container_id === 'pending') {
                doStop();
              } else {
                stopBedrockServer(server.container_id)
                  .then(doStop)
                  .catch(err => {
                    // 404 = el contenedor ya no existe, actualizamos DB de todas formas
                    if (err.statusCode === 404) {
                      doStop();
                    } else {
                      console.error('[PROXY] Error deteniendo servidor:', err.message);
                      sendLocalMenu(client);
                    }
                  });
              }
            } else if (selectedIndex === 2) {
              // Eliminar (confirmar)
              sendDeleteLocalConfirmForm(client, server);
            } else {
              // Volver
              sendLocalMenu(client);
            }

            // ── CONFIRMAR ELIMINACIÓN DE SERVIDOR LOCAL ──
          } else if (packet.form_id === DELETE_LOCAL_CONFIRM_ID) {
            const cachedServer = client._deletingLocalServer;

            if (parsedData === true && cachedServer) {
              // Obtener datos frescos de la BD para evitar container_id obsoleto
              const server = getLocalServerById(cachedServer.id) || cachedServer;

              const doDeleteDb = () => {
                deleteLocalServer(server.id);
                console.log(`[PROXY] \uD83D\uDDD1\uFE0F  Servidor local "${server.name}" eliminado de la BD (mundo conservado).`);
                sendLocalMenu(client);
              };

              // Si el container_id no es válido, borrar solo de la BD
              if (!server.container_id || server.container_id === 'pending') {
                doDeleteDb();
              } else {
                // Intentar eliminar el contenedor; la BD se limpia siempre al final
                removeBedrockServer(server.container_id)
                  .catch(err => {
                    // Cualquier error de Docker se registra pero NO bloquea la limpieza de la BD
                    console.warn(`[PROXY] \u26A0\uFE0F Error al eliminar contenedor (se limpiará de todos modos): ${err.message}`);
                  })
                  .finally(doDeleteDb);
                return; // sendLocalMenu se llama dentro de doDeleteDb (vía finally)
              }
            } else {
              sendLocalMenu(client);
            }
          }

        } catch (error) {
          console.error('[PROXY] Error en formulario:', error);
        }
      });
    });
  });

  server.on('error', (error) => {
    console.error('[PROXY] Error en el servidor:', error);
  });
}

module.exports = {
  startProxy,
  createNetherNetProxyServer,
  extractLoginData,
  decodeJwtPayload,
};