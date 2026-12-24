/** Answer of POST …/reply. The reply is stored either way; `emailError` is set
 * when the visitor has an address but the email was not sent. */
export interface ReplyResult {
	ok: true;
	emailSent?: boolean;
	emailError?: string;
	/** This reply was stored by an earlier request that got no answer. */
	repeated?: boolean;
}

const EMAIL_ERRORS: Record<string, string> = {
	recipient_suppressed:
		"This address bounced or refused our email before. The visitor sees your reply in the chat.",
	recipient_rate_limited:
		"This address got too many emails within an hour. The visitor sees your reply in the chat.",
};

export function describeEmailError(code: string): string {
	return EMAIL_ERRORS[code] ?? "The visitor sees your reply in the chat.";
}
