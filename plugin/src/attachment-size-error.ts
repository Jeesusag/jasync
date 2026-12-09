/** A binary source rejected a read because it exceeded the supported limit. */
export class AttachmentTooLargeError extends Error {
  constructor(){super("Attachment exceeds size limit");this.name="AttachmentTooLargeError";}
}
