/** A binary source rejected a read because it exceeded the supported limit. */
export class AttachmentTooLargeError extends Error {
  constructor(){super("Attachment exceeds size limit");this.name="AttachmentTooLargeError";}
}

/** A read cannot be trusted when its metadata or returned byte count disagrees. */
export class AttachmentReadInconsistentError extends Error {
  constructor(){super("Attachment read is inconsistent");this.name="AttachmentReadInconsistentError";}
}
