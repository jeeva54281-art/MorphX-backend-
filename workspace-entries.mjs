import { fail } from './http-guards.mjs';

const text = value => typeof value === 'string';
const boolean = value => typeof value === 'boolean';
const dateOnly = value => text(value) && /^\d{4}-\d{2}-\d{2}$/.test(value);
const timestamp = value => (typeof value === 'number' || text(value)) && Number.isFinite(new Date(value).getTime());
const notes = value => text(value) || (Array.isArray(value) && value.every(text));
const fields = {
  calendar: { title: text, text, time: text, notes, note: notes, details: notes, description: notes, points: notes, by: text },
  reminders: { id: text, text, dueAt: timestamp, date: dateOnly, time: text, when: text, done: boolean, by: text },
  drafts: { id: text, subject: text, to: text, body: text, by: text, at: timestamp },
  automations: { name: text, trigger: text, action: text, on: boolean }
};

function entries(values, type) {
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(400, 'Invalid ' + type + ' entry.');
    for (const [field, check] of Object.entries(fields[type])) {
      if (value[field] != null && !check(value[field])) throw fail(400, 'Invalid ' + type + ' entry.');
    }
  }
}

export function validateWorkspaceEntries(state) {
  for (const [date, events] of Object.entries(state.calendar)) {
    if (!/^\d{4}-\d{2}-\d{2}$|^(?:[1-9]|[12]\d|3[01])$/.test(date) || !Array.isArray(events)) {
      throw fail(400, 'Invalid calendar day.');
    }
    entries(events, 'calendar');
  }
  for (const type of ['reminders', 'drafts', 'automations']) entries(state[type], type);
}
