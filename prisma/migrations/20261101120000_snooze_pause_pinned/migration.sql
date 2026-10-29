-- Additive. Three features: the "Tomorrow" button (a SNOOZE reminder kind and
-- a table of one-off reminders scheduled for a Berlin date), /pause (a
-- nullable people.paused_until instant) and the pinned flag of a department
-- board. Existing boards start with pinned = false: the first poll after the
-- deployment pins them once (or finds them pinned already) and sets the flag.
-- Existing rows are otherwise untouched.

-- AlterEnum
ALTER TYPE "ReminderKind" ADD VALUE 'SNOOZE';

-- AlterTable
ALTER TABLE "people" ADD COLUMN     "paused_until" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "department_boards" ADD COLUMN     "pinned" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "snoozes" (
    "person_id" UUID NOT NULL,
    "issue_id" VARCHAR(64) NOT NULL,
    "send_on" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "snoozes_pkey" PRIMARY KEY ("person_id","issue_id")
);

-- AddForeignKey
ALTER TABLE "snoozes" ADD CONSTRAINT "snoozes_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE;

