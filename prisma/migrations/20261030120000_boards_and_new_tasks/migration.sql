-- Additive. Department boards (one stored message per department) and the
-- announcement of new assignments (seen issues, and a per-person marker that
-- the person's existing issues were recorded silently). Existing rows are
-- untouched: people.seeded_at starts empty, so every linked person is seeded
-- silently at the first poll after the release.

-- AlterTable
ALTER TABLE "people" ADD COLUMN     "seeded_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "seen_issues" (
    "person_id" UUID NOT NULL,
    "issue_id" VARCHAR(64) NOT NULL,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "identifier" VARCHAR(32),
    "title" VARCHAR(512),
    "url" VARCHAR(1024),
    "team_name" VARCHAR(128),

    CONSTRAINT "seen_issues_pkey" PRIMARY KEY ("person_id","issue_id")
);

-- CreateTable
CREATE TABLE "department_boards" (
    "department_key" VARCHAR(32) NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "topic_id" INTEGER NOT NULL,
    "message_id" INTEGER NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "department_boards_pkey" PRIMARY KEY ("department_key")
);

-- AddForeignKey
ALTER TABLE "seen_issues" ADD CONSTRAINT "seen_issues_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE;

