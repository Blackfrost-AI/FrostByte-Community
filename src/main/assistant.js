import path from 'node:path';
import { app, ipcMain } from 'electron';
import { AssistantService, ASSISTANT_DEVICE_CHANGED } from './assistant-service.js';
import { runtimeModels, RUNTIME_NAMES, MANAGED_PROVIDER, modelId, runtimeModel } from './assistant-runtimes.js';
import { ManagedLlamaRuntime, llamaManifestRoot, verifyLlamaRuntime } from './llama-runtime.js';
import { sparkRequest } from './spark.js';
import { sanitizeSparkResponse } from './spark-schema.js';
import { RemoteChatStream } from './assistant-remote.js';
import { streamChatCompletion } from './assistant-chat.js';
import { assertNetworkWorkAllowed } from './torrent-policy.js';

const POLICY_CODES = new Set([
  'FROSTBYTE_NETWORK_MIGRATION_REQUIRED',
  'FROSTBYTE_NETWORK_RESTART_REQUIRED',
  'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED',
]);
const deviceChangedError = () => Object.assign(new Error('The saved device connection changed. Check the device manually before retrying.'), { code: ASSISTANT_DEVICE_CHANGED });
const recheckDeferredPolicy = (stream, result) => {
  // RemoteChatStream resolves its own pre-send policy denial as false. Recheck
  // the current gate so the outcome retains that coded policy reason; this is
  // validation only and never releases or retries the deferred RPC.
  if (result === false && stream.cancelPending && !stream.cancelSent) assertNetworkWorkAllowed();
  return result;
};

export function registerAssistant({ handle, devices, modelLibrary }) {
  const remoteStreams = new Map();
  // Route runtime events to the renderer that started each conversation so
  // concurrent chats (or a reloaded window) never receive another chat's events.
  const senders = new Map();
  const lastSender = () => [...senders.values()].at(-1) || null;
  const deviceProfile = id => {
    if (typeof devices.profile === 'function') return devices.profile(id);
    if (typeof devices.get === 'function') return devices.get(id);
    return devices.record(id);
  };
  const manifestRoot = llamaManifestRoot(process.resourcesPath);
  const managed = new ManagedLlamaRuntime({
    modelLibrary,
    root: manifestRoot,
    resourcesPath: process.resourcesPath,
    verify: () => verifyLlamaRuntime({ root: manifestRoot, resourcesPath: process.resourcesPath }),
  });
  const assistant = new AssistantService({
    directory: path.join(app.getPath('userData'), 'assistant'),
    local: async () => {
      const rows = await Promise.all(RUNTIME_NAMES.map(async provider => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        try { return await runtimeModels(provider, { signal: controller.signal }); }
        catch (error) {
          if (error?.name !== 'AbortError') throw error;
          return { provider, status: 'offline', models: [], error: 'Runtime is unavailable.' };
        } finally { clearTimeout(timer); }
      }));
      // Managed fallback: saved GGUF models that no running server already offers.
      // Never let a missing or unreadable managed runtime mark Ollama/LM Studio offline.
      const advertised = new Set(rows.flatMap(row => row.models).map(model => model.name));
      let managedStatus = { available: false, running: false, model: null };
      try { managedStatus = managed.status(); } catch { /* fail closed to offline managed runtime */ }
      const managedModels = managedStatus.available
        ? managed.loadableModels().filter(model => !advertised.has(model.name))
            .map(model => runtimeModel('local', MANAGED_PROVIDER, model.name, managedStatus.running && managedStatus.model === model.name ? 'ready' : 'available'))
        : [];
      rows.push({ provider: MANAGED_PROVIDER, status: managedStatus.available ? (managedModels.length ? 'ready' : 'empty') : 'offline', models: managedModels });
      return { models: rows.flatMap(row => row.models), runtimes: rows.map(row => ({ provider: row.provider, status: row.status })) };
    },
    listDevices: async () => devices.list().map(device => ({ id: device.id, name: device.name || device.host || 'Paired device' })),
    remote: async id => {
      const device = deviceProfile(id);
      const status = sanitizeSparkResponse('status', await sparkRequest(device, { action: 'status' }, { timeout: 12000 }));
      if (status.capabilities?.assistant !== 1) throw new Error('Update this device to use the assistant.');
      const response = sanitizeSparkResponse('assistant:models', await sparkRequest(device, { action: 'assistant:models' }, { timeout: 15000 }));
      return { ...response, models: response.models.map(model => ({ ...model, deviceId: id, id: modelId(id, model.provider, model.name) })) };
    },
    chat: async (request, options) => {
      if (request.model.deviceId === 'local') {
        if (request.model.provider === MANAGED_PROVIDER) {
          const session = await managed.ensureLoaded(request.model.name, { signal: options.signal });
          managed.touch();
          return streamChatCompletion({ ...request, model: { ...request.model, port: session.port } }, { ...options, apiKey: session.apiKey });
        }
        return streamChatCompletion(request, options);
      }
      const deviceId = request.model.deviceId;
      let approval = null;
      let stream = null;
      let cancelFailure = null;
      let outcomeSent = false;
      const reportOutcome = (overrides = {}) => {
        if (outcomeSent) return;
        outcomeSent = true;
        const failure = overrides.error || cancelFailure;
        options.onRemoteCancelOutcome?.({
          stream: options.stream,
          deviceId,
          approvalDigest: approval?.digest || '',
          // An aborted reservation alone is not evidence of a remote stream:
          // setup may have failed before RemoteChatStream was constructed.
          cancelPending: stream?.cancelPending === true,
          cancelSent: stream?.cancelSent === true,
          terminal: stream?.terminal === true,
          ...(failure ? { reason: POLICY_CODES.has(failure.code) ? 'policy' : 'transport', code: failure.code } : {}),
          ...overrides,
        });
      };
      try {
        approval = devices.approvalSnapshot(deviceId);
        const device = deviceProfile(deviceId);
        // Stop must tear down the SSH channel so the companion sees the socket
        // close and aborts generation; the explicit cancel action also travels
        // the restricted RPC allowlist as a second, belt-and-braces path.
        const transportAbort = new AbortController();
        const abortTransport = () => transportAbort.abort();
        let streamBroken = false;
        const failStream = () => {
          if (streamBroken) return;
          streamBroken = true;
          try { options.onEvent?.({ type: 'error', message: 'The device sent an invalid chat stream.' }); } catch { /* renderer may be gone */ }
          abortTransport();
        };
        stream = new RemoteChatStream({
          stream: options.stream,
          send: async payload => {
            let response;
            try { response = await sparkRequest(device, payload, { timeout: 15000 }); }
            catch (error) {
              // RemoteChatStream deliberately resolves policy denials as false;
              // retain the coded cause here so the service handoff can report a
              // policy-retry outcome instead of mislabelling it as transport.
              if (payload.action === 'assistant:chat:cancel') cancelFailure ||= error;
              throw error;
            }
            if (payload.action === 'assistant:chat:cancel' && response?.cancelled !== true) {
              throw Object.assign(new Error('The device did not acknowledge the remote cancel.'), { code: 'FROSTBYTE_ASSISTANT_CANCEL_UNCONFIRMED' });
            }
            return response;
          },
          onTimeout: message => {
            if (streamBroken) return;
            try { options.onEvent?.({ type: 'error', message }); } catch { /* renderer may be gone */ }
            abortTransport();
          },
        });
        remoteStreams.set(options.stream, { stream, deviceId, approvalDigest: approval.digest });
        options.signal?.addEventListener('abort', abortTransport, { once: true });
        // Adding a listener after abortion does not replay the event.
        if (options.signal?.aborted) abortTransport();
        // Revoke or replace the pairing mid-stream and the generation dies with it.
        const approvalWatch = setInterval(() => {
          if (!devices.isApprovalCurrent(approval)) { options.onEvent?.({ type: 'cancelled' }); abortTransport(); }
        }, 1000);
        approvalWatch.unref?.();
        try {
          try {
            await sparkRequest(device, { action: 'assistant:chat:start', stream: options.stream, model: request.model, messages: request.messages }, {
              signal: transportAbort.signal,
              onOutput: (value, source) => {
                // This callback runs inside the SSH data listener: a throw here
                // would escape as an uncaughtException and kill the app. Every
                // failure path must degrade to a chat error, never a throw.
                try {
                  if (streamBroken || source === 'stderr') return;
                  if (!devices.isApprovalCurrent(approval)) { abortTransport(); return; }
                  stream.push(Buffer.from(value), options.onEvent);
                } catch { failStream(); }
              },
            });
          } catch (error) {
            if (stream.timedOut) throw new Error('The model stopped responding.');
            if (options.signal?.aborted) throw new Error('cancelled');
            if (streamBroken) throw new Error('The device sent an invalid chat stream.');
            throw error;
          }
          if (streamBroken) throw new Error('The device sent an invalid chat stream.');
          if (stream.timedOut) throw new Error('The model stopped responding.');
          if (!devices.isApprovalCurrent(approval)) throw new Error('The saved device connection changed during this chat.');
          if (options.signal?.aborted) throw new Error('cancelled');
          if (!stream.terminal) throw new Error('The device ended the chat unexpectedly.');
        } finally {
          clearInterval(approvalWatch);
          options.signal?.removeEventListener('abort', abortTransport);
          try { recheckDeferredPolicy(stream, await stream.cancel({ automatic: true })); }
          catch (error) { cancelFailure = error; }
          finally {
            if (remoteStreams.get(options.stream)?.stream === stream) remoteStreams.delete(options.stream);
            reportOutcome({ error: cancelFailure });
          }
        }
      } catch (error) {
        cancelFailure ||= error;
        throw error;
      } finally {
        // Setup failures also settle the service's per-send handoff. No active
        // entry is retained, and no automatic explicit retry is attempted here.
        if (remoteStreams.get(options.stream)?.stream === stream) remoteStreams.delete(options.stream);
        reportOutcome({ error: cancelFailure });
      }
    },
    onEvent: event => {
      const sender = (event?.conversationId && senders.get(event.conversationId)) || lastSender();
      if (sender && !sender.isDestroyed?.()) sender.send('runtime:event', event);
    },
  });
  handle('runtime:models', refresh => assistant.catalog({ refresh: refresh === true }));
  handle('runtime:conversations', () => assistant.conversations());
  handle('runtime:new', () => assistant.create());
  handle('runtime:history', id => assistant.history(id));
  handle('runtime:clear', () => assistant.clear());
  handle('chat:cancel', input => assistant.cancel(input));
  handle('chat:stream', (input, event) => {
    if (assistant.active.size >= 4) throw new Error('Too many chats are running. Stop one before starting another.');
    const key = typeof input?.conversationId === 'string' ? input.conversationId : '';
    const sender = event?.sender || null;
    if (key && sender) senders.set(key, sender);
    let pending;
    try { pending = assistant.send(input); }
    catch (error) { if (key && senders.get(key) === sender) senders.delete(key); throw error; }
    return Promise.resolve(pending).finally(() => { if (key && senders.get(key) === sender) senders.delete(key); });
  }, { withEvent: true });
  assistant.cancelRemote = async session => {
    const active = remoteStreams.get(session?.stream);
    if (!active || active.stream.id !== session.stream) return false;
    const result = recheckDeferredPolicy(active.stream, await active.stream.cancel());
    if (!devices.isApprovalCurrent({ id: active.deviceId, digest: active.approvalDigest })) throw deviceChangedError();
    return result;
  };
  assistant.retryDeferred = async record => {
    const originalApproval = { id: record.deviceId, digest: record.approvalDigest };
    const assertCurrent = () => {
      // isApprovalCurrent takes a fresh approval snapshot internally and
      // compares it with the original digest; never substitute a new profile.
      if (!devices.isApprovalCurrent(originalApproval)) throw deviceChangedError();
    };
    assertCurrent();
    let device;
    try { device = await deviceProfile(record.deviceId); }
    catch (error) {
      // A forgotten/changed device fails closed. If the same approval is still
      // current, an unlock failure is a retryable locked-device outcome.
      assertCurrent();
      return { status: 'retry-required', reason: 'locked', ...(error?.code ? { code: error.code } : {}) };
    }
    assertCurrent();
    let response;
    try {
      response = await sparkRequest(device, { action: 'assistant:chat:cancel', stream: record.stream }, { timeout: 15000 });
    } catch (error) {
      assertCurrent();
      throw error;
    }
    assertCurrent();
    if (response?.cancelled !== true) return { status: 'retry-required', reason: 'transport', code: 'FROSTBYTE_ASSISTANT_CANCEL_UNCONFIRMED' };
    // Acknowledgement only confirms the companion accepted the cancel action;
    // it does not prove that model generation has terminated.
    return { status: 'confirmed', conversationId: record.conversationId, stream: record.stream };
  };
  assistant.stopManagedRuntime = () => managed.stop();
  return assistant;
}
