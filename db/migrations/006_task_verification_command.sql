-- Migration 006: Explicit Task Verification Command Storage
-- Adds verification_command to krusch_tasks to decouple agent test verification
-- from the harness test runner and avoid recursive test execution.

ALTER TABLE krusch_tasks ADD COLUMN IF NOT EXISTS verification_command TEXT;
