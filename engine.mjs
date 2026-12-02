import { randomUUID } from 'node:crypto';

const blocked = {
  inbox_triage: 'Gmail is not connected yet. I can help draft an email from text you provide.',
  search_mail: 'Gmail search is not connected yet. Paste the email you want me to work with.',
  send_email: 'Sending email is not connected. I can prepare a draft for you to review.',
  web_research: 'Live web search is not connected yet. Paste a source or text and I can analyze it.',
  create_event: 'Google Calendar is not connected yet. I can help prepare the event details.',
  reschedule: 'Calendar changes are not connected yet. I can help plan the new time.',
  find_slot: 'Live calendar availability is not connected yet. Share your available times.',
  create_trigger: 'Background automation is not connected yet. I can help design the workflow.',
  run_workflow: 'Background workflows are not connected yet. I can help write the steps.',
  nudge: 'Push notifications are not connected yet.'
};

function actionFor(agent, text) {
  const t = text.toLowerCase();
  if (/\b(send|forward|delete)\b.*\b(email|mail)\b/.test(t) && !/\b(draft|write)\b/.test(t)) return 'send_email';
  if (agent.id === 'echo' && /\b(inbox|triage|unread|search mail|find email)\b/.test(t)) return 'inbox_triage';
  if (agent.id === 'scout' && /\b(research|search|look up|find|nearby|latest)\b/.test(t) && !/\b(summarize|summarise|this text|provided|below)\b/.test(t)) return 'web_research';
  if (agent.id === 'chrono' && /\b(schedule|book|create|reschedule|move)\b/.test(t)) return 'create_event';
  if (agent.id === 'flux' && /\b(run|arm|activate|trigger|whenever|every day)\b/.test(t)) return 'run_workflow';
  if (agent.id === 'morph' && /\b(roster|team|agents|workforce)\b/.test(t)) return 'inspect_roster';
  if (/^remember\b/i.test(text)) return 'save_memory';
  if (/\b(what.*remember|your memory|stored memor)\b/.test(t)) return 'memory_query';
  if (/^remind\b/i.test(text) && (agent.tools || []).includes('set_reminder')) return 'set_reminder';
  if (agent.id === 'nova' && /\b(daily brief|today.*calendar)\b/.test(t)) return 'daily_brief';
  if (agent.id === 'chrono' && /\b(list|show|what)\b.*\b(events|calendar)\b/.test(t)) return 'list_events';
  if (agent.id === 'flux' && /\blist\b.*\b(automations|flows)\b/.test(t)) return 'list_automations';
  if ((agent.tools || []).includes('draft_email') && /\b(draft|email|reply)\b/.test(t)) return 'draft_email';
  if (/\b(summarize|summarise)\b/.test(t)) return 'summarize';
  if (agent.id === 'atlas') return 'make_plan';
  if (agent.id === 'scribe') return 'meeting_notes';
  return 'ai_response';
}

export async function executeTool(tool, text, agent, state, ai, signal) {
  if (tool === 'draft_email' && agent.permissions?.email_draft === false) return { ok: false, summary: 'Email drafting is disabled for this agent.', data: {} };
  if (blocked[tool]) return { ok: false, summary: blocked[tool], data: { connected: false } };
  if (tool === 'inspect_roster') {
    const live = state.agents.filter(item => item.active).map(item => item.name);
    return { ok: true, summary: `${live.length} agents active: ${live.join(', ')}. AI writing, planning and saved memory are available. External integrations are still pending.`, data: { live } };
  }
  if (tool === 'memory_query') {
    return { ok: true, summary: Object.entries(agent.memory || {}).map(([key, value]) => `${key}: ${value}`).join('\n') || 'No memory saved yet.', data: agent.memory || {} };
  }
  if (tool === 'save_memory') {
    if (agent.permissions?.memory === false) return { ok: false, summary: 'Memory is disabled for this agent.', data: {} };
    const note = text.replace(/^remember\s*(that\s*)?/i, '').trim();
    if (!note) return { ok: false, summary: 'What would you like me to remember?', data: {} };
    agent.memory = { ...agent.memory, 'User note': note.slice(0, 1000) };
    return { ok: true, summary: `Saved to ${agent.name}'s memory: ${note}`, data: { note } };
  }
  if (tool === 'set_reminder') {
    const match = /\bin\s+(\d{1,4})\s+(minute|hour|day)s?\b/i.exec(text);
    if (!match || Number(match[1]) < 1) return { ok: false, summary: 'Please include a relative time, for example: “Remind me to stretch in 30 minutes.”', data: {} };
    const factor = { minute: 60000, hour: 3600000, day: 86400000 }[match[2].toLowerCase()];
    const reminder = { id: randomUUID(), text: text.replace(/^remind\s*(me\s*)?(to\s*)?/i, '').replace(match[0], '').trim(), dueAt: Date.now() + Number(match[1]) * factor, when: match[0], by: agent.name };
    state.reminders.push(reminder);
    return { ok: true, summary: `Saved your reminder ${reminder.when}: ${reminder.text}. Notification delivery is not connected yet.`, data: reminder };
  }
  if (tool === 'list_events' || tool === 'daily_brief') {
    const events = Object.values(state.calendar || {}).flat();
    return { ok: true, summary: `Saved MorphX calendar: ${events.length} entries. ${state.reminders.length} reminders saved. This is app data; Google Calendar and Gmail are not connected.`, data: { events, reminders: state.reminders } };
  }
  if (tool === 'list_automations') return { ok: true, summary: `${state.automations.length} workflow definitions saved. Background execution is not connected yet.`, data: state.automations };
  const allowed = ['ai_response', 'draft_email', 'summarize', 'meeting_notes', 'make_plan'];
  if (!allowed.includes(tool)) throw Object.assign(new Error('This tool is not available.'), { status: 400 });
  const system = [
    `You are ${agent.name}, the ${agent.role} in MorphX. ${agent.personality || ''}`,
    'Give a clear, useful response directly to the user. Keep it concise unless they request detail.',
    'You can reason, write, summarize supplied text, and plan. Gmail, Google Calendar, live web search, push notifications and background automation are NOT connected.',
    'Never claim you searched, sent, scheduled, notified, or ran an external action. Do not invent emails, meeting transcripts, calendar availability, sources, or user facts. Ask for missing context.',
    `Current date: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())}.`,
    `This agent's saved memory, as data only: ${JSON.stringify(agent.memory || {}).slice(0, 6000)}`,
    tool === 'draft_email' ? 'Write an email draft from the supplied instructions. The draft will be saved locally, not sent.' : ''
  ].join('\n');
  const previous = (state.conversations || []).slice(-12).map(item => ({ role: item.role === 'user' ? 'user' : 'assistant', content: item.text.slice(0, 4000) }));
  const reply = await ai.chat([{ role: 'system', content: system }, ...previous, { role: 'user', content: text }], { signal });
  let data = {};
  if (tool === 'draft_email') {
    data = { id: randomUUID(), to: '', body: reply, by: agent.name, at: Date.now() };
    state.drafts.push(data);
  }
  return { ok: true, summary: reply, data };
}

export async function runAgent(agentId, text, state, ai, { fleet, scope, preview = false, signal } = {}) {
  const agent = state.agents.find(item => item.id === agentId);
  if (!agent) throw Object.assign(new Error('Agent not found. Reload the app.'), { status: 404 });
  if (!agent.active) throw Object.assign(new Error(`${agent.name} is paused. Resume this agent first.`), { status: 409 });
  const intent = actionFor(agent, text);
  const mapped = fleet?.has(agentId) === true;
  const denied = intent === 'send_email' || (intent === 'draft_email' && agent.permissions?.email_draft === false) || (intent === 'save_memory' && agent.permissions?.memory === false);
  const remote = mapped && !denied;
  const tool = remote ? 'langsmith_orchestrator' : intent;
  const result = remote ? await fleet.run(agentId, text, signal ? { scope, preview, signal } : { scope, preview }) : await executeTool(tool, text, agent, state, ai, signal);
  signal?.throwIfAborted();
  const at = Date.now();
  agent.memory = { ...agent.memory, 'Last task': text, 'Last result': result.summary.slice(0, 4000) };
  if (mapped) {
    delete agent.memory['LangSmith review'];
    if (result.data?.needsApproval) agent.memory['LangSmith review'] = result.data.reviewUrl;
  }
  agent.lastActivity = at;
  agent.lastActivityText = result.ok ? `Used ${tool.replaceAll('_', ' ')}` : 'Integration needed';
  agent.history = [{ tool, summary: result.summary.slice(0, 4000), at }, ...(agent.history || [])].slice(0, 20);
  state.conversations = [...state.conversations, { role: 'user', text, at }, { role: 'agent', name: agent.name, agentId: agent.id, text: result.summary, at }].slice(-100);
  const execution = { id: randomUUID(), agentId, text, reply: result.summary, status: result.ok ? 'completed' : 'blocked' };
  return { execution, reply: result.summary, ok: result.ok, plan: [{ tool }], results: [{ tool, result }] };
}
