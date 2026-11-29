-- CreateEnum
CREATE TYPE "ReminderKind" AS ENUM ('BEFORE', 'DUE', 'OVERDUE');

-- CreateEnum
CREATE TYPE "MuteReason" AS ENUM ('STOPPED', 'DONE');

-- CreateTable
CREATE TABLE "people" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "linear_user_id" VARCHAR(64) NOT NULL,
    "linked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "people_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sent_reminders" (
    "id" UUID NOT NULL,
    "issue_id" VARCHAR(64) NOT NULL,
    "kind" "ReminderKind" NOT NULL,
    "due_date" DATE NOT NULL,
    "person_id" UUID NOT NULL,
    "identifier" VARCHAR(32) NOT NULL,
    "title" VARCHAR(512) NOT NULL,
    "url" VARCHAR(1024) NOT NULL,
    "team_name" VARCHAR(128) NOT NULL,
    "claimed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "message_id" INTEGER,

    CONSTRAINT "sent_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issue_mutes" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "issue_id" VARCHAR(64) NOT NULL,
    "reason" "MuteReason" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_mutes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bot_state" (
    "key" VARCHAR(64) NOT NULL,
    "value" VARCHAR(256) NOT NULL,

    CONSTRAINT "bot_state_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "people_email_key" ON "people"("email");

-- CreateIndex
CREATE UNIQUE INDEX "people_telegram_id_key" ON "people"("telegram_id");

-- CreateIndex
CREATE INDEX "sent_reminders_person_id_issue_id_idx" ON "sent_reminders"("person_id", "issue_id");

-- CreateIndex
CREATE UNIQUE INDEX "sent_reminders_person_issue_kind_due_key" ON "sent_reminders"("person_id", "issue_id", "kind", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "issue_mutes_person_issue_key" ON "issue_mutes"("person_id", "issue_id");

-- AddForeignKey
ALTER TABLE "sent_reminders" ADD CONSTRAINT "sent_reminders_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_mutes" ADD CONSTRAINT "issue_mutes_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE;

