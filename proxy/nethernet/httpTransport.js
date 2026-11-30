'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDataChannelDriver } = require('./datachannelDriver');

const EARLY_MESSAGE_LIMIT = 16;
const EARLY_BYTES_LIMIT = 64 * 1024;

let nethernetModulePromise = null;

/**
 * Carga lazy del módulo ESM `@jsprismarine/nethernet` (compatible con Node 24 CJS).
 */
function loadNetherNetModule() {
  if (!nethernetModulePromise) {
    nethernetModulePromise = import('@jsprismarine/nethernet');
  }
  return nethernetModulePromise;
}

/**
 * Determina la ruta persistente para la llave P-384 de identidad del operador NetherNet.
 * Según la especificación oficial de Mojang (§5.2), mantener la misma llave entre reinicios
 * evita que los clientes en HTTP plano vuelvan a mostrar el diálogo de confianza TOFU.
 *
 * @param {string} [customPath]
 * @returns {string}
 */
function resolveIdentityKeyPath(customPath) {
  if (customPath) return customPath;
  if (process.env.NETHERNET_KEY_PATH) return process.env.NETHERNET_KEY_PATH;
  const dataDir = process.env.DATA_PATH || (fs.existsSync('/app/data') ? '/app/data' : path.resolve(__dirname, '../../profiles'));
  return path.join(dataDir, 'nethernet_host_key.pem');
}

/**
 * Construye una clase transport compatible con `bedrock-protocol` `Server` respaldada
 * por `@jsprismarine/nethernet` (`NetherNetServer` + `HttpSignaling` + `NetherNetIdentity`)
 * y `node-datachannel` (`libdatachannel`).
 *
 * @param {object} [transportOptions]
 * @param {string} [transportOptions.publicIp] IP anunciada para ICE (ej. HOST_IP en Docker)
 * @param {number|string} [transportOptions.udpPorts] Puerto o rango UDP mux para WebRTC
 * @param {string} [transportOptions.identityKeyPath] Ruta del archivo PEM P-384 del operador
 * @param {number} [transportOptions.acceptTimeoutMs] Timeout de negociación WebRTC (default 30s para diálogo TOFU)
 * @param {boolean} [transportOptions.debugLogs] Habilita logs detallados de señalización
 * @param {object} [transportOptions.driver] WebRtcDriver custom (útil para tests)
 */
function createNetherNetHttpTransportClass(transportOptions = {}) {
  return class NetherNetHttpTransport {
    constructor(options, server) {
      this.options = options || {};
      this.server = server;
      this.onOpenConnection = () => {};
      this.onCloseConnection = () => {};
      this.onEncapsulated = () => {};
      this.onError = () => {};
      this.onClose = () => {};

      this.nethernetServer = null;
      this.httpSignaling = null;
      this.boundHttpPort = null;
      this.earlyMessages = new Map();
      this.openIds = new Set();
    }

    /**
     * Construye el JSON de estado para `GET /v1/join` según la especificación oficial
     * de Mojang (NetherNet HTTP Signaling §4).
     */
    buildStatusJson(nn) {
      const motdOpt = this.server.options.motd || {};
      return nn.joinStatusJson({
        motd: motdOpt.motd || 'BedrockGateway',
        levelName: motdOpt.levelId || motdOpt.levelName || 'BedrockGateway',
        protocol: this.server.options.protocolVersion,
        version: this.server.options.version,
        playerCount: this.server.clientCount || 0,
        maxPlayers: this.server.options.maxPlayers || 10,
        gameType: 0,
      });
    }

    updateAdvertisement() {
      // En señalización HTTP el estado se construye dinámicamente por petición en GET /v1/join.
    }

    bufferEarlyMessage(id, buffer) {
      let queue = this.earlyMessages.get(id);
      if (!queue) {
        queue = { buffers: [], bytes: 0 };
        this.earlyMessages.set(id, queue);
      }
      if (queue.buffers.length >= EARLY_MESSAGE_LIMIT || queue.bytes + buffer.byteLength > EARLY_BYTES_LIMIT) {
        return;
      }
      queue.buffers.push(buffer);
      queue.bytes += buffer.byteLength;
    }

    flushEarlyMessages(id, address) {
      const queue = this.earlyMessages.get(id);
      if (!queue) return;
      this.earlyMessages.delete(id);
      for (const buffer of queue.buffers) {
        this.onEncapsulated(buffer, address);
      }
    }

    async listen() {
      const nn = await loadNetherNetModule();
      const driver = transportOptions.driver || createDataChannelDriver();

      const keyPath = resolveIdentityKeyPath(transportOptions.identityKeyPath);
      fs.mkdirSync(path.dirname(keyPath), { recursive: true });
      const identity = nn.NetherNetIdentity.loadOrCreate(keyPath);

      const host = this.options.host || '0.0.0.0';
      const httpPort = this.options.port ?? 19132;
      const publicIp = transportOptions.publicIp ?? process.env.HOST_IP ?? '';
      const defaultUdpPort = httpPort > 0 ? String(httpPort) : '';
      let udpSetting;
      if (transportOptions.udpPorts !== undefined) {
        udpSetting = String(transportOptions.udpPorts);
      } else {
        udpSetting = process.env.NETHERNET_UDP_PORTS || defaultUdpPort;
      }

      const parsedUdp = nn.parseUdpPorts(udpSetting, publicIp);
      const portAllocator = parsedUdp.local ? new nn.PortAllocator(parsedUdp.local) : undefined;

      // 30s por defecto para dar margen al jugador si aparece el diálogo TOFU en su primera conexión HTTP
      const acceptTimeoutMs = transportOptions.acceptTimeoutMs ?? 30_000;

      this.nethernetServer = new nn.NetherNetServer({
        driver,
        ports: portAllocator,
        acceptTimeoutMs,
      });

      this.nethernetServer.on('openConnection', (connection) => {
        const address = String(connection.id);
        const remote = connection.peer.remoteAddress();
        this.openIds.add(connection.id);

        const adapter = {
          address,
          remoteAddress: remote?.address || 'desconocido',
          remotePort: remote?.port || 0,
          get connected() {
            return !connection.closed;
          },
          sendReliable(buffer) {
            if (!connection.closed) {
              connection.send(buffer);
            }
          },
          close(reason) {
            connection.close(reason);
          },
        };

        this.onOpenConnection(adapter);
        this.flushEarlyMessages(connection.id, address);
      });

      this.nethernetServer.on('encapsulated', (buffer, connectionId) => {
        if (!this.openIds.has(connectionId)) {
          this.bufferEarlyMessage(connectionId, buffer);
          return;
        }
        this.onEncapsulated(buffer, String(connectionId));
      });

      this.nethernetServer.on('closeConnection', (connectionId, reason) => {
        this.openIds.delete(connectionId);
        this.earlyMessages.delete(connectionId);
        this.onCloseConnection({ address: String(connectionId) }, reason);
      });

      const debugEnabled = Boolean(transportOptions.debugLogs || process.env.DEBUG);
      const logger = {
        debug: (msg) => {
          if (debugEnabled) console.log(`[NETHERNET] ${msg}`);
        },
        info: (msg) => console.log(`[NETHERNET] ${msg}`),
        warn: (msg) => console.warn(`[NETHERNET] ⚠️ ${msg}`),
        error: (err) => console.error('[NETHERNET] ❌ Error:', err),
      };

      this.httpSignaling = new nn.HttpSignaling({
        answerer: this.nethernetServer,
        status: () => this.buildStatusJson(nn),
        sign: async (answer, dialed) => {
          const advertised = nn.withAdvertisedCandidates(answer, parsedUdp, dialed);
          return identity.sign(advertised);
        },
        logger,
      });

      this.boundHttpPort = await this.httpSignaling.listen(httpPort, host);

      let udpLabel = 'ephemeral/udp';
      if (parsedUdp.local) {
        const rangeSuffix = parsedUdp.local.end === parsedUdp.local.start ? '' : `-${parsedUdp.local.end}`;
        udpLabel = `${parsedUdp.local.start}${rangeSuffix}/udp`;
      }
      const pubLabel = parsedUdp.publicIp ? ` (anunciando IP ${parsedUdp.publicIp})` : '';
      console.log(`[NETHERNET] ✅ HTTP Signaling escuchando en ${host}:${this.boundHttpPort}/tcp + WebRTC ${udpLabel}${pubLabel}`);
    }

    close(reason) {
      this.openIds.clear();
      this.earlyMessages.clear();
      try {
        this.httpSignaling?.close();
      } catch {
        // Ignored: HTTP server may already be closed
      }
      try {
        this.nethernetServer?.close(reason);
      } catch {
        // Ignored: NetherNet server may already be closed
      }
      this.httpSignaling = null;
      this.nethernetServer = null;
    }
  };
}

module.exports = {
  createNetherNetHttpTransportClass,
  loadNetherNetModule,
  resolveIdentityKeyPath,
};
