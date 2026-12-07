import type { AttachmentStorage, S3AttachmentStorage } from '@moonwitness/orm-storage';
import type { createVideoPoster } from '../../whatsapp/media-thumbnail.js';
import type { AttachmentScanner } from '../../whatsapp/clamav-scanner.js';

/** Plugin options supplied by app.ts. */
export type WhatsappRoutesOptions = {
  attachmentStorage: AttachmentStorage;
  attachmentScanner?: AttachmentScanner | null;
  createVideoPoster?: typeof createVideoPoster;
  fetchContactAvatar?: typeof fetch;
};

/**
 * Resolved collaborators handed to every route module.
 *
 * The scanner and poster hook are optional in `WhatsappRoutesOptions` but mandatory here: the
 * plugin resolves the defaults once, so individual handlers never repeat the fallback logic.
 */
export type WhatsappRouteContext = {
  readonly options: WhatsappRoutesOptions;
  readonly attachmentScanner: AttachmentScanner | null;
  readonly createVideoPoster: typeof createVideoPoster;
};

export type Params = { id: string };

/** Storage backends that can hand out presigned upload URLs instead of proxying bytes. */
export type DirectUploadStorage = AttachmentStorage &
  Pick<S3AttachmentStorage, 'createPresignedUpload' | 'head'>;

export type OutgoingUpload = {
  fields: Record<string, string>;
  mediaKey: string | null;
  mediaMime: string;
  mediaFileName: string | null;
  mediaDigest: string;
  mediaSizeBytes: number | null;
};

export type WhatsappAction = 'create' | 'write';

export type WhatsappModel =
  | 'whatsapp.account'
  | 'whatsapp.conversation'
  | 'whatsapp.internal_note'
  | 'whatsapp.label'
  | 'whatsapp.message'
  | 'whatsapp.status'
  | 'whatsapp.group.creation';

export type WhatsAppReaction = {
  emoji: string;
  sender_jid: string | null;
  sender_display_name?: string | null;
  is_from_me: boolean;
  timestamp?: string | null;
};

export interface GoWADeviceStatus {
  is_connected?: boolean;
  is_logged_in?: boolean;
  jid?: string;
}
