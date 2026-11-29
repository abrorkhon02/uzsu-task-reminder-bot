-- Additive. The private ping that goes with a silent group reminder is
-- recorded against the group message, so that it can be deleted when the
-- person handles the reminder and at the end of its Berlin day, also after a
-- restart. No existing table changes.

-- CreateTable
CREATE TABLE "pings" (
    "group_chat_id" BIGINT NOT NULL,
    "group_message_id" INTEGER NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "message_id" INTEGER NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pings_pkey" PRIMARY KEY ("group_chat_id","group_message_id")
);

-- CreateIndex
CREATE INDEX "pings_sent_at_idx" ON "pings"("sent_at");

