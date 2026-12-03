/*
  # Live games: server clock and no edits while a game runs

  - server_now(): the database time, so pages can count down with the server clock instead
    of the device clock (a device a few seconds off ended questions early or late).
  - questions cannot be changed while a game of their quiz is running (a question or its
    leaderboard on screen): the running game finds its question by position, so a save in
    the middle of a game moved players to another question. A game counts as running for at
    most 3 hours after its last question started, so an abandoned game does not lock the quiz.

  Additive: safe to run before the new code is live, and more than once.
*/

CREATE OR REPLACE FUNCTION server_now()
RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT clock_timestamp() $$;

REVOKE ALL ON FUNCTION server_now() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION server_now() TO anon, authenticated;

CREATE OR REPLACE FUNCTION g_block_edits_in_live_game()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM sessions s
    WHERE s.quiz_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.quiz_id ELSE NEW.quiz_id END
      AND s.status IN ('question', 'leaderboard')
      AND coalesce(s.question_started_at, s.started_at, s.created_at) > now() - interval '3 hours'
  ) THEN
    RAISE EXCEPTION 'quiz_in_live_game' USING ERRCODE = 'P0001';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

REVOKE ALL ON FUNCTION g_block_edits_in_live_game() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS block_edits_in_live_game ON questions;
CREATE TRIGGER block_edits_in_live_game
  BEFORE INSERT OR UPDATE OR DELETE ON questions
  FOR EACH ROW EXECUTE FUNCTION g_block_edits_in_live_game();
