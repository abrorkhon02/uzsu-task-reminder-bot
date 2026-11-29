-- Additive. Reminders and new-task notices are posted in the department
-- topics of a group instead of private chats, so a person no longer needs a
-- Telegram id to exist (people.telegram_id becomes nullable; Postgres allows
-- many NULLs in a unique index), and the group message of a reminder or an
-- announcement is recorded so its buttons can be matched to a person.
-- Existing rows are untouched.

-- AlterTable
ALTER TABLE "people" ALTER COLUMN "telegram_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "sent_reminders" ADD COLUMN     "chat_id" BIGINT;

-- AlterTable
ALTER TABLE "seen_issues" ADD COLUMN     "chat_id" BIGINT,
ADD COLUMN     "message_id" INTEGER;

-- CreateIndex
CREATE INDEX "sent_reminders_chat_id_message_id_idx" ON "sent_reminders"("chat_id", "message_id");

-- CreateIndex
CREATE INDEX "seen_issues_chat_id_message_id_idx" ON "seen_issues"("chat_id", "message_id");

