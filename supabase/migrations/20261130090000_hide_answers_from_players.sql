/*
  # Players no longer see the answers before a question ends

  Until now the questions table was readable by everyone, right answers included: during a
  game a player could read them from the browser's network traffic, and anyone could read
  the questions of a private quiz once it had been played (sessions show the quiz id).

  - questions: readable only for quizzes that are public, made by a guest, or your own
    (the same rule as the quizzes table). Hosts, the editor and practice keep working.
  - player_get_questions: what a player of a game receives. Questions that have not ended
    yet come without their answers (right option, accepted answers, slider value, right
    order, solution picture, and the picture of De-zoom and Blocky, which is the answer); a
    fill-the-blanks sentence comes with each missing word
    masked, showing only the letters the hints have given so far. Once a question ends
    (leaderboard) its answers are included.

  - player_reveal_source: for the server only. It gives the picture of the running De-zoom
    or Blocky question to app/api/reveal, which sends players only the revealed part.

  Known limits:
  - A quiz made by a guest stays readable from the table (the guest editor reads it), so in
    games of guest quizzes a determined player can still read the answers.
  - A public quiz stays readable too, by choice: anyone can practice or host it, so its
    answers can always be studied (the dashboard says so next to Public). Only private
    quizzes keep answers secret until each question ends.

  Safe to run more than once. The new pages fall back to the old reads until it runs.
*/

DROP POLICY IF EXISTS "anon_select_questions" ON questions;
DROP POLICY IF EXISTS "select_questions_of_visible_quizzes" ON questions;
CREATE POLICY "select_questions_of_visible_quizzes" ON questions FOR SELECT TO anon, authenticated
  USING (EXISTS (
    SELECT 1 FROM quizzes q
    WHERE q.id = questions.quiz_id
      AND (q.is_public OR q.is_guest OR (auth.uid() IS NOT NULL AND q.owner_id = auth.uid()))
  ));

-- A fill-the-blanks sentence with each missing word masked: same length, spaces kept, and
-- only the letters the hints give at p_elapsed_ms (first letter hint, one more letter every
-- letter_every_ms, never the last letter). Mirrors blankHint in lib/reveal.ts.
CREATE OR REPLACE FUNCTION g_mask_blanks(p_prompt text, p_cfg jsonb, p_elapsed_ms int)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_cfg jsonb := coalesce(p_cfg, '{}'::jsonb);
  v_every numeric := g_cfg_num(v_cfg -> 'letter_every_ms', 0, 0, 60000);
  v_extra int := 0;
  v_rest text := coalesce(p_prompt, '');
  v_out text := '';
  v_m text[];
  v_pos int;
  v_word text;
  v_letters int;
  v_show int;
  v_seen int;
  v_mask text;
  v_ch text;
  i int;
BEGIN
  IF v_every >= 1000 THEN
    v_extra := floor(GREATEST(0, p_elapsed_ms) / round(v_every));
  END IF;
  LOOP
    v_m := regexp_match(v_rest, '\{\{([^{}]*)\}\}');
    EXIT WHEN v_m IS NULL;
    v_pos := position('{{' || v_m[1] || '}}' IN v_rest);
    v_out := v_out || substr(v_rest, 1, v_pos - 1);
    SELECT btrim(a) INTO v_word
      FROM unnest(string_to_array(v_m[1], '|')) WITH ORDINALITY AS t(a, n)
      WHERE btrim(a) <> '' ORDER BY n LIMIT 1;
    v_word := coalesce(v_word, '');
    v_letters := length(replace(v_word, ' ', ''));
    v_show := LEAST(GREATEST(v_letters - 1, 0),
                    CASE WHEN v_cfg ->> 'hint' = 'first' THEN 1 ELSE 0 END + v_extra);
    v_mask := '';
    v_seen := 0;
    FOR i IN 1..length(v_word) LOOP
      v_ch := substr(v_word, i, 1);
      IF v_ch = ' ' THEN
        v_mask := v_mask || ' ';
      ELSE
        v_mask := v_mask || CASE WHEN v_seen < v_show THEN v_ch ELSE '_' END;
        v_seen := v_seen + 1;
      END IF;
    END LOOP;
    v_out := v_out || '{{' || v_mask || '}}';
    v_rest := substr(v_rest, v_pos + length(v_m[1]) + 4);
  END LOOP;
  RETURN v_out || v_rest;
END $$;

-- The questions of a game for one of its players: answers only for questions that ended.
CREATE OR REPLACE FUNCTION player_get_questions(p_session_id uuid, p_player_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_sess sessions;
  v_elapsed int := 0;
  v_out jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM player_secrets ps JOIN players p ON p.id = ps.player_id
    WHERE ps.player_id = p_player_id AND ps.token = p_token AND p.session_id = p_session_id
  ) THEN
    RAISE EXCEPTION 'invalid_player' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_sess FROM sessions WHERE id = p_session_id;
  IF v_sess.status = 'question' AND v_sess.question_started_at IS NOT NULL THEN
    v_elapsed := GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - v_sess.question_started_at)) * 1000))::int;
  END IF;

  SELECT coalesce(jsonb_agg(
           CASE WHEN x.revealed
             THEN to_jsonb(x.q) || jsonb_build_object('many_right', coalesce(cardinality((x.q).correct_indices), 0) > 0)
             ELSE to_jsonb(x.q) || jsonb_build_object(
               'correct_index', -1,
               'correct_indices', NULL,
               'many_right', coalesce(cardinality((x.q).correct_indices), 0) > 0,
               'open_answers', NULL,
               'slider_answer', NULL,
               'reorder_correct_order', NULL,
               'solution_image_url', NULL,
               'image_url', CASE WHEN (x.q).type IN ('dezoom', 'blocky') THEN NULL ELSE (x.q).image_url END,
               'prompt', CASE WHEN (x.q).type = 'blanks'
                              THEN g_mask_blanks((x.q).prompt, (x.q).reveal_config,
                                                 CASE WHEN x.idx = v_sess.current_question_index THEN v_elapsed ELSE 0 END)
                              ELSE (x.q).prompt END)
           END ORDER BY x.idx), '[]'::jsonb)
    INTO v_out
    FROM (
      SELECT o.q, o.idx,
             v_sess.status = 'finished'
             OR o.idx < v_sess.current_question_index
             OR (o.idx = v_sess.current_question_index AND v_sess.status = 'leaderboard') AS revealed
      FROM (
        SELECT q, (row_number() OVER (ORDER BY q.position, q.created_at, q.id) - 1)::int AS idx
        FROM questions q WHERE q.quiz_id = v_sess.quiz_id
      ) o
    ) x;
  RETURN v_out;
END $$;

REVOKE ALL ON FUNCTION g_mask_blanks(text, jsonb, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION player_get_questions(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION player_get_questions(uuid, uuid, uuid) TO anon, authenticated;

-- For the server only (service role): the picture and timing of the running De-zoom or
-- Blocky question of a game, after checking the player. The server draws the revealed part
-- (app/api/reveal); players never receive the picture itself while the question runs.
CREATE OR REPLACE FUNCTION player_reveal_source(p_session_id uuid, p_player_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_sess sessions;
  v_q questions;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM player_secrets ps JOIN players p ON p.id = ps.player_id
    WHERE ps.player_id = p_player_id AND ps.token = p_token AND p.session_id = p_session_id
  ) THEN
    RAISE EXCEPTION 'invalid_player' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_sess FROM sessions WHERE id = p_session_id;
  IF v_sess.status <> 'question' OR v_sess.question_started_at IS NULL THEN
    RAISE EXCEPTION 'not_available' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_q FROM questions WHERE quiz_id = v_sess.quiz_id
    ORDER BY position, created_at, id OFFSET v_sess.current_question_index LIMIT 1;
  IF NOT FOUND OR v_q.type NOT IN ('dezoom', 'blocky') OR v_q.image_url IS NULL THEN
    RAISE EXCEPTION 'not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN jsonb_build_object(
    'question_id', v_q.id, 'type', v_q.type, 'image_url', v_q.image_url, 'reveal_config', v_q.reveal_config,
    'time_limit_ms', v_q.time_limit_ms,
    'elapsed_ms', GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - v_sess.question_started_at)) * 1000))::int);
END $$;

REVOKE ALL ON FUNCTION player_reveal_source(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION player_reveal_source(uuid, uuid, uuid) TO service_role;
