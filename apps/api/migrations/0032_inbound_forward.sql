-- One row per inbound team email and inbox it is copied to, so an email that
-- arrives through Resend and through Ploy Email is copied once. New TABLE: a
-- preview DB without it only loses this check (lib/inbound-once.ts fails open).
-- id is a SHA-256 of Message-ID + recipient; no address is stored.
CREATE TABLE `inbound_forward` (
	`id` text PRIMARY KEY NOT NULL,
	`claimed_at` integer NOT NULL,
	`done_at` integer                              -- null while being sent
);
