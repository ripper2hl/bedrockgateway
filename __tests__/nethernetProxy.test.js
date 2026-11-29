'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JWT = require('jsonwebtoken');

const {
  createNetherNetProxyServer,
  extractLoginData,
  decodeJwtPayload,
} = require('../proxy/bedrockProxy');
const { createDataChannelDriver } = require('../proxy/nethernet/datachannelDriver');
const { loadNetherNetModule, resolveIdentityKeyPath } = require('../proxy/nethernet/httpTransport');
const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer');
const { Framer } = require('bedrock-protocol/src/transforms/framer');
const { initDb } = require('../database/sqliteConfig');

describe('NetherNet — Login helpers (1.26.60 OIDC & Legacy)', () => {
  test('decodeJwtPayload decodifica payloads válidos y devuelve null en entradas inválidas', () => {
    const payload = { xname: 'Alex', xid: '987654321' };
    const encoded = `eyJhbGciOiJFUzM4NCJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
    expect(decodeJwtPayload(encoded)).toEqual(payload);
    expect(decodeJwtPayload('')).toBeNull();
    expect(decodeJwtPayload('not-a-jwt')).toBeNull();
    expect(decodeJwtPayload('a.!!!invalid!!!.c')).toBeNull();
  });

  test('extractLoginData extrae identidad de token OIDC (Bedrock 1.26.10+)', () => {
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const oidcToken = JWT.sign(
      { cpk: pubDer, xid: '555123', xname: 'SwitchHero', leguuid: '22222222-2222-4222-8222-222222222222' },
      kp.privateKey,
      { algorithm: 'ES384', header: { x5u: pubDer } }
    );
    const clientJwt = JWT.sign(
      { GameVersion: '1.26.66', ThirdPartyName: 'SwitchHero' },
      kp.privateKey,
      { algorithm: 'ES384', header: { x5u: pubDer } }
    );

    const extracted = extractLoginData({
      data: {
        params: {
          protocol_version: 2225,
          tokens: {
            identity: JSON.stringify({ AuthenticationType: 0, Certificate: '', Token: oidcToken }),
            client: clientJwt,
          },
        },
      },
    });

    expect(extracted.protocolVersion).toBe(2225);
    expect(extracted.profile).toEqual({
      name: 'SwitchHero',
      uuid: '22222222-2222-4222-8222-222222222222',
      xuid: '555123',
    });
    expect(extracted.skinData.GameVersion).toBe('1.26.66');
  });

  test('extractLoginData soporta cadena legacy Certificate y tolera tokens malformados', () => {
    const legacyPayload = { extraData: { displayName: 'LegacySteve', identity: '33333333-3333-4333-8333-333333333333', XUID: '999' } };
    const fakeJwt = `eyJhbGciOiJFUzM4NCJ9.${Buffer.from(JSON.stringify(legacyPayload)).toString('base64url')}.sig`;
    const extracted = extractLoginData({
      data: {
        params: {
          protocol_version: 2193,
          tokens: {
            identity: JSON.stringify({ Certificate: JSON.stringify({ chain: [fakeJwt] }) }),
            client: 'invalid',
          },
        },
      },
    });

    expect(extracted.profile.name).toBe('LegacySteve');
    expect(extracted.profile.xuid).toBe('999');

    const fallback = extractLoginData({ data: { params: { tokens: { identity: '{broken', client: '' } } } });
    expect(fallback.profile.name).toBe('Jugador');
  });

  test('resolveIdentityKeyPath respeta ruta explícita', () => {
    expect(resolveIdentityKeyPath('/tmp/custom_key.pem')).toBe('/tmp/custom_key.pem');
  });
});

describe('NetherNet HTTP Signaling — E2E Bedrock 1.26.60 (protocolo 2225)', () => {
  let tmpDir;
  let keyPath;
  let server;
  let nn;

  beforeAll(async () => {
    initDb();
    nn = await loadNetherNetModule();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-jest-nn-'));
    keyPath = path.join(tmpDir, 'nethernet_host_key.pem');
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('GET /v1/join responde con el esquema oficial de Mojang y persiste la llave P-384', async () => {
    server = createNetherNetProxyServer({
      host: '127.0.0.1',
      port: 0,
      publicIp: '192.168.3.84',
      udpPorts: '19146',
      identityKeyPath: keyPath,
    });
    await server.listen();

    const httpPort = server.transport.boundHttpPort;
    const res = await fetch(`http://127.0.0.1:${httpPort}/v1/join`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const body = await res.json();
    expect(body).toEqual({
      name: 'BedrockGateway',
      protocol: 2225,
      version: '1.26.60',
      level: 'BedrockGateway',
      players: 0,
      maxPlayers: 10,
      gameType: 0,
    });
    expect(fs.existsSync(keyPath)).toBe(true);
    const keyPemFirst = fs.readFileSync(keyPath, 'utf8');

    // Reiniciar servidor y verificar que conserva exactamente la misma llave (TOFU estable)
    await server.close();
    server = createNetherNetProxyServer({
      host: '127.0.0.1',
      port: 0,
      publicIp: '192.168.3.84',
      udpPorts: '19146',
      identityKeyPath: keyPath,
    });
    await server.listen();
    expect(fs.readFileSync(keyPath, 'utf8')).toBe(keyPemFirst);
  });

  test('Handshake completo WebRTC + Bedrock 1.26.60 entrega modal_form_request del menú principal', async () => {
    server = createNetherNetProxyServer({
      host: '127.0.0.1',
      port: 0,
      publicIp: '192.168.3.84',
      udpPorts: '19147',
      identityKeyPath: keyPath,
    });
    await server.listen();
    const httpPort = server.transport.boundHttpPort;

    const driver = createDataChannelDriver();
    const clientIdentity = nn.NetherNetIdentity.client();
    let answerSdp = '';
    const client = new nn.NetherNetClient({
      driver,
      signal: async (sig) => {
        if (sig.type !== nn.SignalType.ConnectRequest) return;
        const signedOffer = await clientIdentity.sign(sig.data);
        const res = await fetch(`http://127.0.0.1:${httpPort}/v1/join/${client.networkId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/sdp' },
          body: signedOffer,
        });
        expect(res.status).toBe(200);
        answerSdp = await res.text();
        const verified = await nn.verifySelfSignedIdentity(answerSdp);
        client.handleSignal(
          new nn.SignalStructure(nn.SignalType.ConnectResponse, client.connectionId, verified.description)
        );
      },
    });

    const ser = createSerializer('1.26.60');
    const des = createDeserializer('1.26.60');
    const frameCtx = {
      batchHeader: null,
      compressionAlgorithm: 'deflate',
      compressionHeader: 0,
      compressionLevel: 7,
      compressionThreshold: 512,
      compressionReady: false,
      features: { compressorInHeader: true },
      versionGreaterThanOrEqualTo: () => true,
    };

    const sendPacket = (name, params) => {
      const encoded = ser.createPacketBuffer({ name, params });
      const batch = new Framer(frameCtx);
      batch.addEncodedPacket(encoded);
      client.send(batch.encode());
    };

    const receivedNames = [];
    const menuPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout esperando modal_form_request. Recibidos: ${receivedNames.join(', ')}`));
      }, 10_000);

      client.on('encapsulated', (buf) => {
        try {
          const packets = Framer.decode(frameCtx, buf);
          for (const raw of packets) {
            const { name, params } = des.parsePacketBuffer(raw).data;
            receivedNames.push(name);

            if (name === 'network_settings') {
              frameCtx.compressionReady = true;
              const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
              const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
              const oidcToken = JWT.sign(
                { cpk: pubDer, xid: '1234567890', xname: 'SwitchTester', leguuid: '11111111-1111-4111-8111-111111111111' },
                kp.privateKey,
                { algorithm: 'ES384', header: { x5u: pubDer } }
              );
              const clientJwt = JWT.sign(
                { GameVersion: '1.26.66', ThirdPartyName: 'SwitchTester' },
                kp.privateKey,
                { algorithm: 'ES384', header: { x5u: pubDer } }
              );
              sendPacket('login', {
                protocol_version: 2225,
                tokens: {
                  identity: JSON.stringify({ AuthenticationType: 0, Certificate: '', Token: oidcToken }),
                  client: clientJwt,
                },
              });
            } else if (name === 'resource_packs_info') {
              sendPacket('resource_pack_client_response', {
                response_status: 'have_all_packs',
                response_status_name: 'have_all_packs',
              });
            } else if (name === 'resource_pack_stack') {
              sendPacket('resource_pack_client_response', {
                response_status: 'completed',
                response_status_name: 'completed',
              });
            } else if (name === 'play_status' && params.status === 'player_spawn') {
              sendPacket('request_chunk_radius', { chunk_radius: 4, max_radius: 8 });
              sendPacket('set_local_player_as_initialized', { runtime_entity_id: 1n });
            } else if (name === 'modal_form_request') {
              clearTimeout(timer);
              resolve({ form_id: params.form_id, data: JSON.parse(params.data) });
            }
          }
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    try {
      const connected = new Promise((r) => client.once('connected', r));
      await client.connect();
      await connected;

      expect(answerSdp).toContain('a=identity:');
      expect(answerSdp).toContain('192.168.3.84');
      expect(answerSdp).toContain('19147');

      sendPacket('request_network_settings', { client_protocol: 2225 });
      const menu = await menuPromise;

      expect(menu.form_id).toBe(1000);
      expect(menu.data.title).toBe('BedrockGateway');
      expect(Array.isArray(menu.data.buttons)).toBe(true);
      expect(menu.data.buttons.length).toBeGreaterThanOrEqual(2);
      expect(receivedNames).toContain('item_registry');
      expect(receivedNames).toContain('start_game');
      expect(receivedNames).toContain('level_chunk');
      expect(receivedNames).not.toContain(0);
    } finally {
      client.close();
    }
  }, 15_000);
});
