CREATE TABLE IF NOT EXISTS "scan_state" (
	"chain_id" integer NOT NULL,
	"mandate" text NOT NULL,
	"scanned_to" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scan_state_chain_id_mandate_pk" PRIMARY KEY("chain_id","mandate")
);
