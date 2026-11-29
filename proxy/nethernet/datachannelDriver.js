'use strict';

const ndc = require('node-datachannel');

let loggerInitialized = false;
let peerCounter = 0;

/**
 * Envuelve un DataChannel de `node-datachannel` para cumplir con la interfaz
 * `DriverChannel` de `@jsprismarine/nethernet`.
 *
 * @param {import('node-datachannel').DataChannel} dc
 */
function wrapDataChannel(dc) {
  let state = dc.isOpen() ? 'open' : 'connecting';
  const openListeners = [];
  const closeListeners = [];
  const messageListeners = [];

  dc.onOpen(() => {
    state = 'open';
    for (const cb of openListeners) cb();
  });

  dc.onClosed(() => {
    state = 'closed';
    for (const cb of closeListeners) cb();
  });

  dc.onMessage((msg) => {
    let buf;
    if (Buffer.isBuffer(msg)) {
      buf = msg;
    } else if (msg instanceof ArrayBuffer) {
      buf = Buffer.from(msg);
    } else if (ArrayBuffer.isView(msg)) {
      buf = Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength);
    } else {
      buf = Buffer.from(String(msg));
    }
    for (const cb of messageListeners) cb(buf);
  });

  return {
    label: dc.getLabel(),
    get readyState() {
      return dc.isOpen() ? 'open' : state;
    },
    get bufferedAmount() {
      return dc.bufferedAmount();
    },
    send(data) {
      return dc.sendMessageBinary(data);
    },
    close() {
      state = 'closed';
      dc.close();
    },
    onOpen(listener) {
      if (dc.isOpen()) listener();
      else openListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
  };
}

/**
 * Crea un `WebRtcDriver` compatible con `@jsprismarine/nethernet` respaldado
 * por `node-datachannel` (bindings N-API de libdatachannel, compatible con Node 24).
 *
 * Cumple con la guía oficial de Mojang (NetherNet HTTP Signaling §6):
 * - TCP Candidate Policy: disabled (`enableIceTcp: false`)
 * - Full ICE: espera a `gatheringState === 'complete'` antes de entregar el SDP
 * - Soporta `enableIceUdpMux` + `portRangeBegin`/`portRangeEnd` para Docker
 *
 * @param {{ logLevel?: import('node-datachannel').LogLevel }} [options]
 */
function createDataChannelDriver(options = {}) {
  if (!loggerInitialized) {
    const onLog = options.onLog || ((level, message) => {
      if (level === 'Error' || level === 'Fatal') {
        console.error(`[WEBRTC:${level}] ${message}`);
      }
    });
    ndc.initLogger(options.logLevel || 'Warning', onLog);
    loggerInitialized = true;
  }

  return {
    createPeer(config = {}) {
      const rtcConfig = {
        iceServers: config.iceServers ? [...config.iceServers] : [],
        enableIceTcp: false,
        enableIceUdpMux: config.enableIceUdpMux ?? false,
        portRangeBegin: config.portRangeBegin ?? 0,
        portRangeEnd: config.portRangeEnd ?? 0,
      };
      if (config.bindAddress) {
        rtcConfig.bindAddress = config.bindAddress;
      }

      const pc = new ndc.PeerConnection(`nethernet-${++peerCounter}`, rtcConfig);
      const stateListeners = [];
      const iceListeners = [];
      const channelListeners = [];

      let settled = false;
      let resolveDesc;
      let rejectDesc;
      const descPromise = new Promise((resolve, reject) => {
        resolveDesc = resolve;
        rejectDesc = reject;
      });
      // Evita unhandledRejection si el peer se cierra antes de pedir localDescription()
      descPromise.catch(() => {});

      const checkGatheringComplete = () => {
        if (settled) return;
        if (pc.gatheringState() === 'complete') {
          const ld = pc.localDescription();
          if (ld?.sdp) {
            settled = true;
            resolveDesc(ld.sdp);
          }
        }
      };

      pc.onGatheringStateChange((gatheringState) => {
        if (gatheringState === 'complete') checkGatheringComplete();
      });

      pc.onStateChange((peerState) => {
        if (!settled && (peerState === 'closed' || peerState === 'failed')) {
          settled = true;
          rejectDesc(new Error(`WebRTC peer ended before localDescription (${peerState})`));
        }
        for (const cb of stateListeners) cb(peerState);
      });

      pc.onIceStateChange((iceState) => {
        for (const cb of iceListeners) cb(iceState);
      });

      pc.onDataChannel((dc) => {
        const wrapped = wrapDataChannel(dc);
        for (const cb of channelListeners) cb(wrapped);
      });

      return {
        get state() {
          return pc.state();
        },
        get iceState() {
          return pc.iceState();
        },
        setRemoteDescription(type, sdp) {
          pc.setRemoteDescription(sdp, type);
          checkGatheringComplete();
        },
        addRemoteCandidate(candidate, sdpMid) {
          pc.addRemoteCandidate(candidate, sdpMid ?? '0');
        },
        createDataChannel(label, dcOpts) {
          const dc = dcOpts ? pc.createDataChannel(label, dcOpts) : pc.createDataChannel(label);
          checkGatheringComplete();
          return wrapDataChannel(dc);
        },
        localDescription() {
          checkGatheringComplete();
          return descPromise;
        },
        onDataChannel(listener) {
          channelListeners.push(listener);
        },
        onStateChange(listener) {
          stateListeners.push(listener);
        },
        onIceStateChange(listener) {
          iceListeners.push(listener);
        },
        remoteAddress() {
          const pair = pc.getSelectedCandidatePair();
          return pair ? { address: pair.remote.address, port: pair.remote.port } : undefined;
        },
        localAddress() {
          const pair = pc.getSelectedCandidatePair();
          return pair ? { address: pair.local.address, port: pair.local.port } : undefined;
        },
        roundTripTime() {
          const rtt = pc.rtt();
          return typeof rtt === 'number' && rtt > 0 ? rtt : undefined;
        },
        close() {
          pc.close();
        },
      };
    },
  };
}

module.exports = {
  createDataChannelDriver,
  wrapDataChannel,
};
