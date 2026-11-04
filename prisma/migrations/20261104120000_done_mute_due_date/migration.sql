-- Additive. A DONE mute remembers the due date the task had when Done was
-- pressed, so the mute can end once the task is open again with another date.
-- Existing rows get NULL, which counts as "no date at the press".

-- AlterTable
ALTER TABLE "issue_mutes" ADD COLUMN "due_date" DATE;
