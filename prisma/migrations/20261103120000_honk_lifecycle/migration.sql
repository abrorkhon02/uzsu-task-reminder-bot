-- Additive. Every message the bot posts in a department topic about one task
-- (reminder, snoozed reminder, new-task notice) is recorded with the state
-- that drives its removal: live, handled (removed 24 hours after the person
-- pressed a button) or gone. No existing table changes. Messages posted
-- before the deployment are not in the table and are left alone.

-- CreateEnum
CREATE TYPE "HonkKind" AS ENUM ('BEFORE', 'DUE', 'OVERDUE', 'SNOOZE', 'NEW_TASK');

-- CreateEnum
CREATE TYPE "HonkState" AS ENUM ('live', 'handled', 'gone');

-- CreateTable
CREATE TABLE "honks" (
    "chat_id" BIGINT NOT NULL,
    "message_id" INTEGER NOT NULL,
    "person_id" UUID NOT NULL,
    "issue_id" VARCHAR(64) NOT NULL,
    "kind" "HonkKind" NOT NULL,
    "identifier" VARCHAR(32) NOT NULL,
    "title" VARCHAR(512) NOT NULL,
    "url" VARCHAR(1024) NOT NULL,
    "posted_at" TIMESTAMPTZ(3) NOT NULL,
    "state" "HonkState" NOT NULL DEFAULT 'live',
    "remove_after" TIMESTAMPTZ(3),

    CONSTRAINT "honks_pkey" PRIMARY KEY ("chat_id","message_id")
);

-- CreateIndex
CREATE INDEX "honks_person_id_issue_id_state_idx" ON "honks"("person_id", "issue_id", "state");

-- CreateIndex
CREATE INDEX "honks_state_remove_after_idx" ON "honks"("state", "remove_after");

