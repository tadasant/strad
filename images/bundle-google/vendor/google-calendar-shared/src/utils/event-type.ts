import type { CalendarEvent } from '../types.js';

/**
 * Google's event types that accept only some fields on update. Today that is
 * `fromGmail`, the events Gmail creates from a booking or reservation email.
 * Google's event-types guide lists what the API may change on one: colorId,
 * reminders, visibility, transparency, status, attendees and the extended
 * properties. Everything else is refused or dropped: a summary change is a
 * 400, and a description change answers 200 and is discarded.
 */
export const FROM_GMAIL = 'fromGmail';

/** The update tool's arguments a `fromGmail` event does not accept. */
export const FROM_GMAIL_LOCKED_ARGS = [
  'summary',
  'description',
  'location',
  'start_datetime',
  'start_date',
  'start_timezone',
  'end_datetime',
  'end_date',
  'end_timezone',
  'attachments',
] as const;

export function lockedArgsIn(args: Record<string, unknown>): string[] {
  return FROM_GMAIL_LOCKED_ARGS.filter((name) => args[name] !== undefined);
}

export function fromGmailRefusal(eventId: string, locked: string[]): string {
  return (
    `Event ${eventId} was created by Gmail from an email (Google eventType "fromGmail"). ` +
    `Google does not let any API client change its ${locked.join(', ')}: ` +
    'a title change is rejected, and a description change is accepted and then discarded. ' +
    'Nothing was changed. On this event update_calendar_event can still set show_as / transparency and attendees, ' +
    'and delete_calendar_event removes it. To keep a corrected copy, create a new event with ' +
    'create_calendar_event and then delete this one.'
  );
}

/** The `**Type:**` line the read tools print for an event that is not a plain one. */
export function eventTypeLine(event: Pick<CalendarEvent, 'eventType'>): string {
  if (event.eventType === FROM_GMAIL) {
    return '**Type:** Created from Gmail (fromGmail): title, time, location and description cannot be edited; it can be deleted\n';
  }
  if (event.eventType && event.eventType !== 'default') {
    return `**Type:** ${event.eventType}\n`;
  }
  return '';
}
