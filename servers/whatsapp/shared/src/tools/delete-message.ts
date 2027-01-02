import {
  args,
  CHAT_ID_DESCRIPTION,
  guard,
  ok,
  requiredString,
  UNOFFICIAL,
  type BridgeFactory,
  type ToolDefinition,
} from "./shared.js";

/** Takes back what whatsapp_send_message said. Never anybody else's message. */
export function deleteMessageTool(bridge: BridgeFactory): ToolDefinition {
  return {
    name: "whatsapp_delete_message",
    description:
      "Delete a message THE PAIRED ACCOUNT ITSELF SENT, for everyone in the chat. Use it to " +
      "take back a post that was wrong or has been superseded. It cannot be undone, and the " +
      'chat shows "This message was deleted" in its place. It counts toward the sending ' +
      "limits (6 a minute, 60 an hour).\n\n" +
      "Only a message with from_me: true, and only within WhatsApp's two days of sending. On " +
      "a person's own number that includes what they typed on their phone: sent_by_bridge: " +
      "true marks the ones sent from here.\n\n" +
      '`status: "accepted"` means WhatsApp\'s server took the delete. Each recipient\'s app ' +
      "then removes its own copy, and WhatsApp does not report one that did not (a very old " +
      "app, for example). People may have read it already.\n\n" +
      "Anything else is an error, and nothing was deleted by that call, with one exception: " +
      '"did not confirm" means it may or may not be gone, and repeating is safe.\n\n' +
      `${UNOFFICIAL}\n\n` +
      'Example: {"chat_id":"120363012345678901@g.us","message_id":"3EB0A1B2C3D4E5F6",' +
      '"status":"accepted"}',
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: CHAT_ID_DESCRIPTION },
        message_id: {
          type: "string",
          description:
            "The `id` whatsapp_send_message returned, or one from whatsapp_get_messages in " +
            'the same chat, e.g. "3EB0A1B2C3D4E5F6".',
        },
      },
      required: ["chat_id", "message_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: (raw) =>
      guard(async () => {
        const input = args(raw);
        return ok(
          await (
            await bridge()
          ).deleteMessage({
            chat_id: requiredString(input, "chat_id"),
            message_id: requiredString(input, "message_id"),
          }),
        );
      }),
  };
}
