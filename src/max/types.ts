import { z } from 'zod';

/**
 * zod schemas for the MAX payloads we use. Source of truth: OpenAPI `max-messenger/api-schema`
 * v0.0.34. Only fields we read are declared; unknown keys are stripped, never rejected.
 * Parse with `parseMaxJson` first so int64 ids arrive exact.
 */

/** int64 id (number or exact decimal string) → string. Never use it for `mid` (already a string). */
export const idSchema = z
  .union([z.number().int(), z.string().regex(/^-?\d+$/)])
  .transform((v) => String(v));

export const userSchema = z.object({
  user_id: idSchema,
  first_name: z.string().optional(),
  last_name: z.string().nullish(),
  // Not in the v0.0.34 User schema, but present in its own `bot_started` example.
  name: z.string().nullish(),
  username: z.string().nullish(),
  is_bot: z.boolean().optional(),
});
export type MaxUser = z.infer<typeof userSchema>;

export const userWithPhotoSchema = userSchema.extend({
  avatar_url: z.string().nullish(),
  full_avatar_url: z.string().nullish(),
});
export type MaxUserWithPhoto = z.infer<typeof userWithPhotoSchema>;

export const recipientSchema = z.object({
  chat_id: idSchema.nullish(),
  chat_type: z.string(),
  user_id: idSchema.nullish(),
});
export type MaxRecipient = z.infer<typeof recipientSchema>;

// ─── Attachments ──────────────────────────────────────────────────────────────

const urlPayload = z.object({ url: z.string(), token: z.string().optional() });

const knownAttachmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('image'),
    payload: urlPayload.extend({ photo_id: idSchema.optional() }),
  }),
  z.object({
    type: z.literal('video'),
    payload: urlPayload,
    thumbnail: z.object({ url: z.string() }).nullish(),
    duration: z.number().nullish(),
  }),
  z.object({
    type: z.literal('audio'),
    payload: urlPayload,
    transcription: z.string().nullish(),
  }),
  z.object({
    type: z.literal('file'),
    payload: urlPayload,
    filename: z.string().optional(),
    size: z.number().optional(),
  }),
  z.object({
    type: z.literal('sticker'),
    payload: urlPayload.extend({ code: z.string().optional() }),
  }),
  z.object({
    type: z.literal('contact'),
    payload: z.object({
      vcf_info: z.string().nullish(),
      max_info: userSchema.nullish(),
    }),
  }),
  z.object({
    type: z.literal('share'),
    payload: z.object({ url: z.string().nullish() }).nullish(),
    title: z.string().nullish(),
    description: z.string().nullish(),
  }),
  z.object({ type: z.literal('location'), latitude: z.number(), longitude: z.number() }),
  z.object({ type: z.literal('inline_keyboard') }),
]);

/**
 * Anything that is not a well-formed known attachment (new type, or a known type with an odd
 * payload) becomes `{ type: 'unknown' }` so one attachment never sinks the whole message.
 */
const unknownAttachmentSchema = z.unknown().transform((raw) => ({
  type: 'unknown' as const,
  raw_type:
    typeof raw === 'object' && raw !== null && typeof (raw as { type?: unknown }).type === 'string'
      ? (raw as { type: string }).type
      : undefined,
}));

export const attachmentSchema = z.union([knownAttachmentSchema, unknownAttachmentSchema]);
export type MaxAttachment = z.infer<typeof attachmentSchema>;

// ─── Messages ─────────────────────────────────────────────────────────────────

export const messageBodySchema = z.object({
  mid: z.string(),
  seq: idSchema.optional(),
  text: z.string().nullish(),
  attachments: z.array(attachmentSchema).nullish(),
});
export type MaxMessageBody = z.infer<typeof messageBodySchema>;

export const linkedMessageSchema = z.object({
  type: z.string(),
  sender: userSchema.nullish(),
  chat_id: idSchema.optional(),
  message: messageBodySchema,
});

export const messageSchema = z.object({
  sender: userSchema.nullish(),
  recipient: recipientSchema,
  timestamp: z.number(),
  link: linkedMessageSchema.nullish(),
  // Required in the schema, but documented as null for a forward-only message.
  body: messageBodySchema.nullish(),
});
export type MaxMessage = z.infer<typeof messageSchema>;

// ─── Updates ──────────────────────────────────────────────────────────────────

export const SUBSCRIBED_UPDATE_TYPES = [
  'message_created',
  'message_edited',
  'message_removed',
  'bot_started',
  'bot_stopped',
] as const;

const knownUpdateSchema = z.discriminatedUnion('update_type', [
  z.object({
    update_type: z.literal('message_created'),
    timestamp: z.number(),
    // Required in the schema, but MAX sometimes omits it (some voice messages): see D6.5.
    message: messageSchema.optional(),
    user_locale: z.string().nullish(),
  }),
  z.object({
    update_type: z.literal('message_edited'),
    timestamp: z.number(),
    message: messageSchema,
  }),
  z.object({
    update_type: z.literal('message_removed'),
    timestamp: z.number(),
    message_id: z.string(),
    chat_id: idSchema,
    user_id: idSchema,
  }),
  z.object({
    update_type: z.literal('bot_started'),
    timestamp: z.number(),
    chat_id: idSchema,
    user: userSchema,
    payload: z.string().nullish(),
    user_locale: z.string().nullish(),
  }),
  // Same shape as bot_started (real capture); `payload` never appears.
  z.object({
    update_type: z.literal('bot_stopped'),
    timestamp: z.number(),
    chat_id: idSchema,
    user: userSchema,
    user_locale: z.string().nullish(),
  }),
]);

/** Update types we do not subscribe to are tolerated, not rejected. */
const otherUpdateSchema = z
  .object({
    update_type: z
      .string()
      .refine((t) => !(SUBSCRIBED_UPDATE_TYPES as readonly string[]).includes(t)),
    timestamp: z.number().optional(),
  })
  .transform((u) => ({
    update_type: 'unknown' as const,
    raw_update_type: u.update_type,
    timestamp: u.timestamp,
  }));

/** A malformed subscribed update still fails: the caller logs it, per update. */
export const updateSchema = z.union([knownUpdateSchema, otherUpdateSchema]);
export type MaxUpdate = z.infer<typeof updateSchema>;

// ─── Other resources ──────────────────────────────────────────────────────────

export const subscriptionSchema = z.object({
  url: z.string(),
  time: z.number().optional(),
  update_types: z.array(z.string()).nullish(),
});
export type MaxSubscription = z.infer<typeof subscriptionSchema>;

export const chatSchema = z.object({
  chat_id: idSchema,
  type: z.string(),
  status: z.string().optional(),
  title: z.string().nullish(),
  dialog_with_user: userWithPhotoSchema.nullish(),
});
export type MaxChat = z.infer<typeof chatSchema>;

export const uploadEndpointSchema = z.object({
  url: z.string(),
  // Returned for video/audio only.
  token: z.string().nullish(),
});

export const videoDetailsSchema = z.object({
  token: z.string(),
  urls: z.record(z.string(), z.string().nullish()).nullish(),
  thumbnail: z.object({ url: z.string() }).nullish(),
  width: z.number().optional(),
  height: z.number().optional(),
  duration: z.number().optional(),
});
export type MaxVideoDetails = z.infer<typeof videoDetailsSchema>;
