
const bridge = window.frostbyte;
const byId = id => document.getElementById(id);
const panel = byId('assistant-panel');
const toggle = byId('assistant-toggle');
const select = byId('assistant-model-select');
const messages = byId('assistant-messages');
const input = byId('assistant-input');
const send = byId('assistant-send');
const stop = byId('assistant-stop');
const error = byId('assistant-error');
const stateLabel = byId('assistant-model-state');
const MANUAL_CANCEL_WARNING = 'Remote stop unconfirmed—check the device manually.';
const RETRY_CANCEL_WARNING = 'Remote stop is unconfirmed. Retry remote stop or check the device manually.';
let catalog = null;
let current = null;
let generating = false;
let activeText = null;
let activeReasoning = null;
let activeReasoningText = '';
let activeStream = null;
let unsubscribe = () => {};
let generation = 0;
let transitioning = false;
let activeConversation = null;
let activeCancelInFlight = false;
let cancelWarning = '';
// Exact retry context survives generating=false, panel close, history reloads,
// and conversation switches. No stream object or device credential enters it.
const pendingCancels = new Map();
const pendingKey = (conversationId, stream) => `${conversationId}\0${stream}`;
const currentPending = () => [...pendingCancels.values()].filter(item => item.conversationId === current?.id).at(-1) || null;
function rememberPending(conversationId, stream, expiresAt) {
  if (typeof conversationId !== 'string' || typeof stream !== 'string' || !Number.isFinite(expiresAt)) return null;
  const key = pendingKey(conversationId, stream);
  const previous = pendingCancels.get(key);
  const record = { conversationId, stream, expiresAt, inFlight: previous?.inFlight === true };
  pendingCancels.set(key, record);
  return record;
}
function forgetPending(conversationId, stream) {
  if (typeof conversationId !== 'string' || typeof stream !== 'string') return;
  pendingCancels.delete(pendingKey(conversationId, stream));
}
function reconcilePending(conversationId, records) {
  const incoming = Array.isArray(records) ? records.filter(item => item && typeof item.stream === 'string' && Number.isFinite(item.expiresAt)) : [];
  const streams = new Set(incoming.map(item => item.stream));
  let removed = false;
  for (const [key, record] of pendingCancels) {
    if (record.conversationId === conversationId && !streams.has(record.stream)) {
      pendingCancels.delete(key);
      removed = true;
    }
  }
  for (const item of incoming) rememberPending(conversationId, item.stream, item.expiresAt);
  // History is the fallback when no sender remains to receive cancel-stale.
  // Never silently make an unconfirmed remote stop disappear on reload/TTL.
  if (removed) setCancelWarning(MANUAL_CANCEL_WARNING);
  else renderCancelState();
}
function renderCancelState() {
  const pending = currentPending();
  stop.hidden = !generating && !pending;
  stop.textContent = generating ? 'Stop' : 'Retry remote stop';
  stop.disabled = generating ? activeCancelInFlight : !pending || pending.inFlight;
  byId('assistant-clear').disabled = generating || transitioning || pendingCancels.size > 0;
  if (!generating && (cancelWarning || pendingCancels.size || stateLabel.textContent === 'Remote stop needs attention')) {
    stateLabel.textContent = cancelWarning || pendingCancels.size ? 'Remote stop needs attention' : 'Ready · models stay auto-discovered';
  }
}
function setCancelWarning(text) { cancelWarning = text; showError(text); renderCancelState(); }
function setTransitioning(value) { transitioning = value; send.disabled = value || generating || !select.value; renderCancelState(); }

function showError(text = '') { const visible = text || cancelWarning; error.textContent = visible; error.hidden = !visible; }
function setGenerating(value) {
  generating = value;
  send.disabled = value; send.hidden = value;
  select.disabled = value;
  input.disabled = value;
  renderCancelState();
  if (!value && cancelWarning) showError(cancelWarning);
}
function resultPair(result, fallback = {}) {
  return {
    conversationId: result?.conversationId || fallback.conversationId || current?.id,
    stream: result?.stream || fallback.stream || null,
  };
}
function handleCancelResult(result, fallback = {}) {
  if (!result || typeof result !== 'object') return;
  const pair = resultPair(result, fallback);
  if (result.status === 'retry-required') {
    rememberPending(pair.conversationId, pair.stream, result.expiresAt);
    setCancelWarning(RETRY_CANCEL_WARNING);
    return;
  }
  if (result.status === 'confirmed' || result.status === 'local-cancelled' && ['confirmed', 'terminal', 'not-required'].includes(result.remote)) {
    forgetPending(pair.conversationId, pair.stream);
    if (result.status === 'confirmed' || result.remote === 'confirmed') {
      setCancelWarning('Remote cancel acknowledged; generation termination is not confirmed.');
    } else if (result.remote === 'terminal') setCancelWarning('The remote chat was already terminal.');
    else setCancelWarning('');
  }
}
function handleCancelError(err, fallback = {}) {
  const pair = resultPair(null, fallback);
  if (['FROSTBYTE_ASSISTANT_CANCEL_STALE', 'FROSTBYTE_ASSISTANT_DEVICE_CHANGED'].includes(err?.code)) {
    forgetPending(pair.conversationId, pair.stream);
    setCancelWarning(MANUAL_CANCEL_WARNING);
    return;
  }
  setCancelWarning(err?.message ? `Remote stop is unconfirmed: ${err.message}` : RETRY_CANCEL_WARNING);
}
async function requestActiveCancel() {
  if (!generating || !current || activeCancelInFlight) return;
  const pair = { conversationId: current.id, stream: activeStream };
  activeCancelInFlight = true;
  renderCancelState();
  try {
    // Legacy active stop aborts the current generation synchronously in main.
    // Deferred retry below always uses the exact stored conversation/stream pair.
    const result = await bridge.chatCancel(pair.conversationId);
    handleCancelResult(result, pair);
  } catch (err) { handleCancelError(err, pair); }
  finally { activeCancelInFlight = false; renderCancelState(); }
}
async function retryPendingCancel(pending) {
  if (generating || !pending || pending.inFlight) return;
  const pair = { conversationId: pending.conversationId, stream: pending.stream };
  pending.inFlight = true;
  renderCancelState();
  try {
    const result = await bridge.chatCancel(pair);
    handleCancelResult(result, pair);
  } catch (err) { handleCancelError(err, pair); }
  finally {
    const latest = pendingCancels.get(pendingKey(pair.conversationId, pair.stream));
    if (latest) latest.inFlight = false;
    renderCancelState();
  }
}
function appendMessage(role, content, label = null) {
  const empty = messages.querySelector('.assistant-empty'); if (empty) empty.remove();
  const article = document.createElement('article'); article.className = `assistant-message ${role}`;
  const heading = document.createElement('div'); heading.className = 'assistant-message-role'; heading.textContent = role === 'user' ? 'You' : label || select.selectedOptions[0]?.textContent?.split(' · ')[0] || 'Assistant';
  const text = document.createElement('div'); text.className = 'assistant-message-content'; text.textContent = content;
  article.append(heading, text); messages.append(article); messages.scrollTop = messages.scrollHeight;
  return text;
}
function attachReasoning(textNode) {
  const details = document.createElement('details'); details.className = 'assistant-reasoning';
  const summary = document.createElement('summary'); summary.textContent = 'Thinking…';
  const body = document.createElement('div'); body.className = 'assistant-reasoning-text';
  details.append(summary, body); textNode.parentNode.insertBefore(details, textNode);
  activeReasoningText = '';
  activeReasoning = { details, summary, body };
  return activeReasoning;
}
async function loadHistory(id, { force = false } = {}) {
  if ((generating || transitioning) && !force) return;
  const epoch = ++generation;
  setTransitioning(true);
  let record;
  try { record = await bridge.runtimeHistory(id); }
  finally { setTransitioning(false); }
  if (epoch !== generation) return;
  current = record;
  reconcilePending(record.id, record.pendingCancels);
  if (record.pendingCancels?.length && !cancelWarning) setCancelWarning(RETRY_CANCEL_WARNING);
  messages.replaceChildren();
  // History keeps its own model label: the currently selected model may differ.
  for (const message of current.messages) appendMessage(message.role, message.content, message.role === 'assistant' ? (current.model || 'Assistant') : null);
  if (!current.messages.length) { messages.replaceChildren(); const empty = document.createElement('p'); empty.className = 'assistant-empty'; empty.textContent = 'Start a conversation with a model on one of your devices.'; messages.append(empty); }
  await renderHistory().catch(() => {});
}
async function renderHistory() {
  const list = byId('assistant-history'); const rows = await bridge.runtimeConversations(); list.replaceChildren();
  for (const row of rows) {
    const button = document.createElement('button'); button.type = 'button'; button.className = `assistant-history-item${current?.id === row.id ? ' active' : ''}`;
    button.textContent = row.preview;
    const time = document.createElement('time'); time.textContent = new Date(row.updated).toLocaleDateString(); button.append(time);
    button.addEventListener('click', () => loadHistory(row.id).catch(() => showError('Could not load this conversation.')));
    list.append(button);
  }
}
async function createConversation({ force = false } = {}) {
  if ((generating || transitioning) && !force) return;
  const epoch = ++generation;
  setTransitioning(true);
  let conversation;
  try { conversation = await bridge.runtimeNew(); }
  finally { setTransitioning(false); }
  if (epoch !== generation) return;
  await loadHistory(conversation.id, { force: true });
}
const PROVIDER_LABELS = { ollama: 'Ollama', lmstudio: 'LM Studio', llamacpp: 'llama.cpp', vllm: 'vLLM', sglang: 'SGLang', 'frostbyte-llama': 'FrostByte runtime' };
async function discover(refresh = false) {
  stateLabel.textContent = 'Looking for runtimes on this computer and paired devices…'; select.disabled = true;
  try {
    catalog = await bridge.runtimeModels(refresh);
    select.replaceChildren();
    let total = 0;
    for (const device of catalog.devices) {
      if (!device.models.length) continue;
      const group = document.createElement('optgroup'); group.label = device.name;
      for (const model of device.models) {
        const option = document.createElement('option'); option.value = model.id; option.textContent = `${model.name} · ${model.state === 'ready' ? 'Running' : 'Available'} · ${PROVIDER_LABELS[model.provider] || model.provider}`;
        group.append(option); total++;
      }
      select.append(group);
    }
    if (!total) { const option = document.createElement('option'); option.value = ''; option.textContent = 'No chat models found'; option.disabled = true; select.append(option); }
    stateLabel.textContent = total ? `${total} model${total === 1 ? '' : 's'} · auto-discovered, no endpoints needed` : 'Add a model to your library, or start Ollama, LM Studio, llama.cpp, vLLM or SGLang, then refresh. Paired devices may need a companion update.';
    send.disabled = !total || generating;
  } catch {
    catalog = null;
    select.replaceChildren();
    const option = document.createElement('option'); option.value = ''; option.textContent = 'Model discovery unavailable'; select.append(option);
    send.disabled = true;
    showError('Model discovery is unavailable. You can retry without changing endpoint settings.');
  }
  select.disabled = generating;
  // Discovery settles asynchronously; never let its model-count/onboarding
  // status overwrite a newer remote-cancel warning or pending intent.
  renderCancelState();
  if (cancelWarning) showError(cancelWarning);
}
async function sendMessage() {
  if (generating || transitioning) return;
  showError();
  const content = input.value.trim();
  if (!content) return;
  if (!select.value) { showError('Choose a model first.'); return; }
  if (!catalog) { showError('Model discovery is unavailable. Refresh to try again.'); return; }
  if (!current) {
    const epoch = generation;
    setTransitioning(true);
    try { current = await bridge.runtimeNew(); } finally { setTransitioning(false); }
    if (epoch !== generation) return;
  }
  const conversation = current;
  activeConversation = conversation.id;
  const chosen = catalog.devices.flatMap(device => device.models).find(model => model.id === select.value);
  if (chosen?.provider === 'frostbyte-llama' && chosen.state !== 'ready') stateLabel.textContent = 'Loading this model into the FrostByte runtime… first load can take a minute.';
  setGenerating(true); input.value = ''; appendMessage('user', content);
  const textNode = appendMessage('assistant', ''); activeText = textNode; activeReasoning = null;
  try { await bridge.chatStream({ conversationId: conversation.id, modelId: select.value, content }); }
  catch (err) { if (textNode.isConnected && !textNode.textContent) textNode.textContent = 'Chat stopped.'; if (!String(err?.message).includes('cancelled')) showError('The model could not complete this request. Check that its runtime is still running.'); }
  finally {
    if (textNode.isConnected && !textNode.textContent) textNode.textContent = activeReasoning ? 'The model finished with a thought process only — expand it above.' : 'The model returned an empty response.';
    if (activeReasoning) activeReasoning.summary.textContent = 'Thought process';
    setGenerating(false); if (activeText === textNode) { activeStream = null; activeText = null; activeReasoning = null; activeConversation = null; }
    renderCancelState();
    if (cancelWarning) showError(cancelWarning);
    await renderHistory().catch(() => {});
  }
}
function handleEvent(event) {
  // Cancel lifecycle events are not generation frames: process them even when
  // their conversation is in the background or generating has already ended.
  if (event?.type === 'pending-cancel') {
    rememberPending(event.conversationId, event.stream, event.expiresAt);
    setCancelWarning(RETRY_CANCEL_WARNING);
    return;
  }
  if (event?.type === 'cancel-stale') {
    forgetPending(event.conversationId, event.stream);
    setCancelWarning(MANUAL_CANCEL_WARNING);
    return;
  }
  // Bind every frame to the exact conversation + job this send started; a stale
  // completion can never finish a newer message after a history switch.
  if (!event || !current || event.conversationId !== current.id || event.conversationId !== activeConversation) return;
  if (event.type === 'delta' && activeText && event.stream === activeStream) {
    if (activeReasoning) activeReasoning.summary.textContent = 'Thought process';
    activeText.textContent += event.text; messages.scrollTop = messages.scrollHeight;
  }
  if (event.type === 'reasoning' && activeText && event.stream === activeStream) {
    const block = activeReasoning || attachReasoning(activeText);
    activeReasoningText += event.text;
    if (activeReasoningText.length > 16384) activeReasoningText = activeReasoningText.slice(-16384);
    block.body.textContent = activeReasoningText;
    if (block.details.open) messages.scrollTop = messages.scrollHeight;
  }
  if (event.type === 'start') { activeStream = event.stream; }
  if (event.type === 'capped' && activeText && event.stream === activeStream) {
    activeText.textContent += '\n\n[Response stopped: history limit reached.]';
    stateLabel.textContent = 'Response stopped at the history limit';
  }
  if (event.type === 'error') showError('The model could not complete the request.');
}
async function close() {
  // Closing may explicitly stop an active generation, but never releases a
  // deferred retry. The exact pending pair remains stored for a later click.
  if (generating) await requestActiveCancel();
  panel.hidden = true; toggle.setAttribute('aria-expanded', 'false');
}
export function initAssistant() {
  if (!bridge?.runtimeModels) return;
  toggle.addEventListener('click', () => {
    if (!panel.hidden) return close();
    panel.hidden = false; toggle.setAttribute('aria-expanded', 'true');
    Promise.all([discover(), bridge.runtimeConversations().then(rows => rows.length ? loadHistory(rows[0].id) : createConversation())]).catch(() => showError('The assistant could not start.'));
    unsubscribe(); unsubscribe = bridge.onRuntimeEvent(handleEvent);
    input.focus();
  });
  byId('assistant-close').addEventListener('click', close);
  byId('assistant-refresh').addEventListener('click', () => discover(true));
  byId('assistant-new').addEventListener('click', () => createConversation().catch(() => showError('Could not create a conversation.')));
  byId('assistant-clear').addEventListener('click', async () => {
    if (generating || transitioning) return;
    if (pendingCancels.size) { showError('Clear All is unavailable while a remote stop is pending.'); return; }
    if (!window.confirm('Clear all local assistant conversations on this computer? This cannot be undone.')) return;
    setTransitioning(true);
    try {
      await bridge.runtimeClear();
    } catch (err) {
      if (pendingCancels.size) showError('Clear All was rejected because a remote stop is still pending.');
      else showError(err?.message || 'Could not clear assistant conversations. They were not removed.');
      return;
    } finally { setTransitioning(false); }
    current = null; messages.replaceChildren();
    await createConversation({ force: true }).catch(() => showError('Could not create a conversation.'));
  });
  send.addEventListener('click', () => sendMessage().catch(() => { setGenerating(false); showError('Could not send this message.'); }));
  stop.addEventListener('click', () => {
    if (generating) void requestActiveCancel();
    else void retryPendingCancel(currentPending());
  });
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send.click(); } });
}
