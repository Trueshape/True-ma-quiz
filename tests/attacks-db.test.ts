import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asRole, createDb } from './helpers/db';

/*
  Attacks on the database, as a visitor or a signed-in user would try them through the
  public Supabase API (anon key). Every attempt must fail. Tests marked it.fails document a
  known weakness: they pass while the weakness exists and turn red once it is fixed.
*/

type Json = Record<string, any>;

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const NIL = '00000000-0000-0000-0000-000000000000';

let db: PGlite;
const asAnon = <T,>(fn: () => Promise<T>) => asRole(db, 'anon', {}, fn);
const asUser = <T,>(id: string, fn: () => Promise<T>) => asRole(db, 'authenticated', { sub: id }, fn);
const call = async (fn: string, args: unknown[] = []): Promise<any> => {
  const params = args.map((_, i) => `$${i + 1}`).join(',');
  const res = await db.query<{ r: any }>(`select ${fn}(${params}) as r`, args as any[]);
  return res.rows[0].r;
};
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return `${e.code ?? ''} ${e.message}`;
  }
  return 'no error';
};

let privateQuiz: string;
let guestQuiz: Json;
let otherGuestQuiz: Json;
let sessionId: string;
let hostToken: string;
let otherSession: Json;
let eve: Json;
let mallory: Json;

const mc = { type: 'mc', prompt: 'Capitale?', options: ['Roma', 'Parigi', 'Berlino'], correct_index: 1, time_limit_ms: 20000, points_value: 1000 };

beforeAll(async () => {
  db = await createDb();
  await db.query(
    `insert into auth.users(id, email, encrypted_password, raw_user_meta_data) values
       ($1, 'alice@truemaquiz.local', 'hash-a', '{"nickname":"AliceA"}'),
       ($2, 'bob@truemaquiz.local', 'hash-b', '{"nickname":"BobBob"}')`,
    [ALICE, BOB]
  );
  privateQuiz = (await asUser(ALICE, () => call('create_quiz', ['Segreto', null, null]))).quiz.id;
  await asUser(ALICE, () => call('save_quiz', [privateQuiz, null, { title: 'Segreto' }, [mc]]));
  guestQuiz = await asAnon(() => call('create_quiz', ['Ospite', null, 'G1']));
  otherGuestQuiz = await asAnon(() => call('create_quiz', ['Altro ospite', null, 'G2']));
  await asAnon(() => call('save_quiz', [guestQuiz.quiz.id, guestQuiz.token, { title: 'Ospite' }, [mc]]));

  const s = await asUser(ALICE, () => call('create_session', [privateQuiz, 'SEC234']));
  sessionId = s.session.id;
  hostToken = s.host_token;
  otherSession = await asAnon(() => call('create_session', [guestQuiz.quiz.id, 'OTH234']));
  eve = await asAnon(() => call('join_session_by_code', ['SEC234', 'Eve']));
  mallory = await asAnon(() => call('join_session_by_code', ['SEC234', 'Mallory']));
  await asAnon(() => call('host_update_session', [sessionId, hostToken, 'question', 0, true, true, false, false]));
}, 120000);

describe('direct writes to tables', () => {
  const tables = ['quizzes', 'questions', 'sessions', 'players', 'answers', 'profiles'];

  it.each(tables)('nobody can insert, change or delete rows of %s', async (table) => {
    for (const run of [asAnon, (fn: () => Promise<unknown>) => asUser(BOB, fn)]) {
      expect(await run(() => failure(db.query(`delete from ${table}`)))).toContain('permission denied');
      const key = table === 'profiles' ? 'user_id' : 'id';
      expect(await run(() => failure(db.query(`update ${table} set ${key} = ${key}`)))).toContain('permission denied');
      expect(await run(() => failure(db.query(`insert into ${table} default values`)))).toContain('permission denied');
    }
  });

  it('a player cannot raise their own score', async () => {
    const err = await asAnon(() => failure(db.query(`update players set score = 999999 where id = $1`, [eve.player.id])));
    expect(err).toContain('permission denied');
  });
});

describe('secrets', () => {
  it.each(['session_secrets', 'player_secrets', 'quiz_secrets', 'session_codes', 'account_recovery'])('nobody can read %s', async (table) => {
    expect(await asAnon(() => failure(db.query(`select * from ${table}`)))).toContain('permission denied');
    expect(await asUser(ALICE, () => failure(db.query(`select * from ${table}`)))).toContain('permission denied');
  });

  it('the room code is not in the sessions table', async () => {
    const res = await asAnon(() => db.query<{ code: string | null }>(`select code from sessions where id = $1`, [sessionId]));
    expect(res.rows[0].code).toBeNull();
  });

  it('internal helper functions cannot be called from outside', async () => {
    for (const fn of ['quiz_can_edit(gen_random_uuid(), null)', 'join_session(gen_random_uuid(), \'x\')', 'g_recovery_code()', 'handle_new_user()']) {
      expect(await asAnon(() => failure(db.query(`select ${fn}`)))).toContain('permission denied');
    }
  });
});

describe('cheating in a live game', () => {
  it('a player cannot answer for someone else', async () => {
    const err = await asAnon(() => failure(call('submit_answer', [sessionId, mallory.player.id, eve.token, 1, null, null, null, null, null])));
    expect(err).toContain('invalid_player');
  });

  it('a player cannot use a token from another game', async () => {
    const outsider = await asAnon(() => call('join_session_by_code', ['OTH234', 'Outsider']));
    const err = await asAnon(() => failure(call('submit_answer', [sessionId, outsider.player.id, outsider.token, 1, null, null, null, null, null])));
    expect(err).toContain('invalid_player');
  });

  it('a player cannot answer the same question twice to keep the best score', async () => {
    await asAnon(() => call('submit_answer', [sessionId, eve.player.id, eve.token, 0, null, null, null, null, null]));
    const err = await asAnon(() => failure(call('submit_answer', [sessionId, eve.player.id, eve.token, 1, null, null, null, null, null])));
    expect(err).toContain('23505');
  });

  it('answers sent after the time limit are refused', async () => {
    await db.query(`update sessions set question_started_at = now() - interval '60 seconds' where id = $1`, [sessionId]);
    const err = await asAnon(() => failure(call('submit_answer', [sessionId, mallory.player.id, mallory.token, 1, null, null, null, null, null])));
    expect(err).toContain('too_late');
    await db.query(`update sessions set question_started_at = now() where id = $1`, [sessionId]);
  });

  it('nobody sees the other answers while the question is running', async () => {
    const res = await asAnon(() => db.query(`select * from answers where session_id = $1`, [sessionId]));
    expect(res.rows).toHaveLength(0);
  });

  it('only the host controls the game: a wrong token or another game\'s token is refused', async () => {
    expect(await asAnon(() => failure(call('host_update_session', [sessionId, NIL, 'finished', null, false, false, true, false])))).toContain('invalid_host');
    expect(await asAnon(() => failure(call('host_update_session', [sessionId, otherSession.host_token, 'finished', null, false, false, true, false])))).toContain('invalid_host');
    expect(await asAnon(() => failure(call('host_get_code', [sessionId, otherSession.host_token])))).toContain('invalid_host');
    expect(await asAnon(() => failure(call('host_game_stats', [sessionId, NIL])))).toContain('invalid_host');
  });

  it('huge answers are cut, not stored whole', async () => {
    // Questions cannot change while a game runs: change them with the game back in the lobby.
    await asAnon(() => call('host_update_session', [sessionId, hostToken, 'lobby', null, false, false, false, true]));
    await db.query(`update questions set type = 'open', open_answers = '{Parigi}' where quiz_id = $1`, [privateQuiz]);
    await asAnon(() => call('host_update_session', [sessionId, hostToken, 'question', 0, true, false, false, false]));
    await asAnon(() => call('submit_answer', [sessionId, eve.player.id, eve.token, null, null, null, 'x'.repeat(100000), null, null]));
    const res = await db.query<{ n: number }>(`select length(open_text) as n from answers where player_id = $1`, [eve.player.id]);
    expect(res.rows[0].n).toBe(500);
    await asAnon(() => call('host_update_session', [sessionId, hostToken, 'lobby', null, false, false, false, true]));
    await db.query(`update questions set type = 'mc', open_answers = null where quiz_id = $1`, [privateQuiz]);
  });

  it('a player cannot read the right answer of a private quiz from the questions table', async () => {
    const res = await asAnon(() => db.query<{ correct_index: number }>(`select correct_index from questions where quiz_id = $1`, [privateQuiz]));
    expect(res.rows).toHaveLength(0);
  });
});

describe('other people\'s quizzes', () => {
  it('a private quiz is invisible to others', async () => {
    expect((await asAnon(() => db.query(`select * from quizzes where id = $1`, [privateQuiz]))).rows).toHaveLength(0);
    expect((await asUser(BOB, () => db.query(`select * from quizzes where id = $1`, [privateQuiz]))).rows).toHaveLength(0);
  });

  it('nobody else can edit, delete, publish or start a game with it', async () => {
    expect(await asUser(BOB, () => failure(call('save_quiz', [privateQuiz, null, { title: 'Preso' }, []])))).toContain('not_allowed');
    expect(await asAnon(() => failure(call('save_quiz', [privateQuiz, NIL, { title: 'Preso' }, []])))).toContain('not_allowed');
    expect(await asUser(BOB, () => failure(call('delete_quiz', [privateQuiz, null])))).toContain('not_allowed');
    expect(await asUser(BOB, () => failure(call('set_quiz_public', [privateQuiz, true])))).toMatch(/not_allowed|not_found/);
    expect(await asUser(BOB, () => failure(call('create_session', [privateQuiz, 'BOB234'])))).toContain('quiz_not_available');
    expect(await asUser(BOB, () => failure(call('quiz_stats', [privateQuiz, null])))).toContain('not_allowed');
  });

  it('a guest cannot edit another guest\'s quiz with their own token', async () => {
    const err = await asAnon(() => failure(call('save_quiz', [otherGuestQuiz.quiz.id, guestQuiz.token, { title: 'Preso' }, []])));
    expect(err).toContain('not_allowed');
  });

  it('the questions of a private quiz stay private even after it was played', async () => {
    const leaked = await asAnon(() => db.query<{ quiz_id: string }>(`select quiz_id from sessions`));
    const ids = leaked.rows.map((r) => r.quiz_id);
    expect(ids).toContain(privateQuiz); // the quiz id itself is public: it is in the sessions table
    const res = await asAnon(() => db.query(`select prompt from questions where quiz_id = $1`, [privateQuiz]));
    expect(res.rows).toHaveLength(0);
  });
});

describe('malicious text', () => {
  it('SQL in names and titles is stored as plain text', async () => {
    const evil = "x'); DROP TABLE quizzes; --";
    const joined = await asAnon(() => call('join_session_by_code', ['OTH234', evil.slice(0, 30)]));
    expect(joined.player.nickname).toBe(evil.slice(0, 30));
    const q = await asAnon(() => call('create_quiz', [evil, evil, 'G3']));
    expect(q.quiz.title).toBe(evil);
    expect((await db.query(`select count(*)::int as n from quizzes`)).rows[0]).toMatchObject({ n: expect.any(Number) });
  });

  it('too many questions or an oversized quiz are refused', async () => {
    const many = Array.from({ length: 101 }, () => mc);
    expect(await asAnon(() => failure(call('save_quiz', [guestQuiz.quiz.id, guestQuiz.token, { title: 'Ospite' }, many])))).toContain('invalid_questions');
    const long = [{ ...mc, prompt: 'x'.repeat(1_100_000) }];
    expect(await asAnon(() => failure(call('save_quiz', [guestQuiz.quiz.id, guestQuiz.token, { title: 'Ospite' }, long])))).toContain('invalid_questions');
  });
});

describe('accounts', () => {
  it('nobody can take a username that is already used', async () => {
    expect(await asUser(BOB, () => failure(call('set_profile', ['alicea'])))).toContain('nickname_taken');
  });

  it('a recovery code cannot reset an account that has none', async () => {
    expect(await asAnon(() => call('reset_password_with_code', ['AliceA', 'AAAA-AAAA-AAAA', 'nuova-password']))).toEqual({ ok: false, error: 'invalid_code' });
    const hash = await db.query<{ p: string }>(`select encrypted_password as p from auth.users where id = $1`, [ALICE]);
    expect(hash.rows[0].p).toBe('hash-a');
  });

  it('a visitor cannot make a recovery code or a profile', async () => {
    expect(await asAnon(() => failure(call('create_recovery_code')))).toContain('permission denied');
    expect(await asAnon(() => failure(call('set_profile', ['Intruso1'])))).toContain('permission denied');
  });

  it('nobody can upload pictures into someone else\'s folder', async () => {
    for (const bucket of ['avatars', 'question-images']) {
      const err = await asUser(BOB, () => failure(db.query(`insert into storage.objects(bucket_id, name) values ($1, $2)`, [bucket, `${ALICE}/x.jpg`])));
      expect(err).toContain('row-level security');
    }
  });
});

describe('questions as a player receives them', () => {
  let gameId: string;
  let host: string;
  let ann: Json;
  const blanks = {
    type: 'blanks', prompt: 'La capitale della {{Francia|France}} è {{Parigi}}', options: [], time_limit_ms: 30000, points_value: 1000,
    reveal_config: { hint: 'first', letter_every_ms: 5000 },
  };
  const questionsFor = (p: Json) => asAnon(() => call('player_get_questions', [gameId, p.player.id, p.token]));
  const setStatus = (status: string, index: number, timer = false) =>
    asAnon(() => call('host_update_session', [gameId, host, status, index, timer, false, false, false]));

  beforeAll(async () => {
    const quiz = (await asUser(ALICE, () => call('create_quiz', ['Partita', null, null]))).quiz.id;
    await asUser(ALICE, () =>
      call('save_quiz', [quiz, null, { title: 'Partita' }, [
        { ...mc, correct_indices: [1, 2], solution_image_url: 'https://x.test/sol.jpg' },
        { type: 'open', prompt: 'Fiume?', options: [], open_answers: ['Tevere'], time_limit_ms: 20000, points_value: 1000 },
        { type: 'slider', prompt: 'Anno?', options: [], slider_min: 0, slider_max: 100, slider_answer: 42, time_limit_ms: 20000, points_value: 1000 },
        blanks,
      ]])
    );
    const s = await asUser(ALICE, () => call('create_session', [quiz, 'PLY234']));
    gameId = s.session.id;
    host = s.host_token;
    ann = await asAnon(() => call('join_session_by_code', ['PLY234', 'Ann']));
  });

  it('before a question ends, its answers are not sent', async () => {
    await setStatus('question', 0, true);
    const qs = await questionsFor(ann);
    expect(qs).toHaveLength(4);
    expect(qs[0]).toMatchObject({ prompt: 'Capitale?', options: ['Roma', 'Parigi', 'Berlino'], correct_index: -1, correct_indices: null, many_right: true, solution_image_url: null });
    expect(qs[1].open_answers).toBeNull();
    expect(qs[2]).toMatchObject({ slider_answer: null, slider_min: 0, slider_max: 100 });
    expect(JSON.stringify(qs)).not.toMatch(/Tevere|Parigi\}|France|"slider_answer":42/);
  });

  it('the missing words of a sentence arrive masked, with only the hinted letters', async () => {
    await setStatus('question', 3, true);
    expect((await questionsFor(ann))[3].prompt).toBe('La capitale della {{F______}} è {{P_____}}');
    await db.query(`update sessions set question_started_at = clock_timestamp() - interval '11 seconds' where id = $1`, [gameId]);
    expect((await questionsFor(ann))[3].prompt).toBe('La capitale della {{Fra____}} è {{Par___}}');
    await db.query(`update sessions set question_started_at = clock_timestamp() - interval '600 seconds' where id = $1`, [gameId]);
    expect((await questionsFor(ann))[3].prompt).toBe('La capitale della {{Franci_}} è {{Parig_}}');
  });

  it('once a question ends, its answers arrive; later ones stay hidden', async () => {
    await setStatus('leaderboard', 0);
    const qs = await questionsFor(ann);
    expect(qs[0]).toMatchObject({ correct_index: 1, correct_indices: [1, 2], solution_image_url: 'https://x.test/sol.jpg' });
    expect(qs[1].open_answers).toBeNull();
    await setStatus('finished', 3);
    const all = await questionsFor(ann);
    expect(all[1].open_answers).toEqual(['Tevere']);
    expect(all[3].prompt).toBe(blanks.prompt);
  });

  it('only players of the game receive them', async () => {
    expect(await failure(asAnon(() => call('player_get_questions', [gameId, ann.player.id, NIL])))).toContain('invalid_player');
    expect(await failure(asAnon(() => call('player_get_questions', [gameId, eve.player.id, eve.token])))).toContain('invalid_player');
  });

  // KNOWN LIMIT: a guest's quiz stays readable from the questions table (the guest editor
  // reads it), so in games of guest quizzes a player can still read the answers.
  it.fails('in a game of a guest quiz, the answers cannot be read from the table', async () => {
    const res = await asAnon(() => db.query(`select correct_index from questions where quiz_id = $1`, [guestQuiz.quiz.id]));
    expect(res.rows).toHaveLength(0);
  });
});

describe('De-zoom and Blocky pictures in a live game', () => {
  let gameId: string;
  let host: string;
  let ann: Json;
  const picture = 'https://x.test/eiffel.jpg';
  const asServer = <T,>(fn: () => Promise<T>) => asRole(db, 'service_role', {}, fn);

  beforeAll(async () => {
    const quiz = (await asUser(ALICE, () => call('create_quiz', ['Foto', null, null]))).quiz.id;
    await asUser(ALICE, () =>
      call('save_quiz', [quiz, null, { title: 'Foto' }, [
        { type: 'blocky', prompt: 'Cosa?', options: [], image_url: picture, open_answers: ['Torre Eiffel'], time_limit_ms: 30000, points_value: 1000, reveal_config: { tiles: 16, cols: 4, rows: 4 } },
        mc,
      ]])
    );
    const s = await asUser(ALICE, () => call('create_session', [quiz, 'PIC234']));
    gameId = s.session.id;
    host = s.host_token;
    ann = await asAnon(() => call('join_session_by_code', ['PIC234', 'Ann']));
    await asAnon(() => call('host_update_session', [gameId, host, 'question', 0, true, true, false, false]));
  });

  it('while the question runs, players do not receive the picture', async () => {
    const qs = await asAnon(() => call('player_get_questions', [gameId, ann.player.id, ann.token]));
    expect(qs[0].image_url).toBeNull();
    expect(JSON.stringify(qs)).not.toContain('eiffel.jpg');
  });

  it('only the server can read the picture of the running question, for a real player', async () => {
    const src = await asServer(() => call('player_reveal_source', [gameId, ann.player.id, ann.token]));
    expect(src).toMatchObject({ type: 'blocky', image_url: picture, time_limit_ms: 30000 });
    expect(src.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(await asAnon(() => failure(call('player_reveal_source', [gameId, ann.player.id, ann.token])))).toContain('permission denied');
    expect(await asUser(ALICE, () => failure(call('player_reveal_source', [gameId, ann.player.id, ann.token])))).toContain('permission denied');
    expect(await asServer(() => failure(call('player_reveal_source', [gameId, ann.player.id, NIL])))).toContain('invalid_player');
  });

  it('the server gets nothing for other question types or when no question runs', async () => {
    await asAnon(() => call('host_update_session', [gameId, host, 'question', 1, true, false, false, false]));
    expect(await asServer(() => failure(call('player_reveal_source', [gameId, ann.player.id, ann.token])))).toContain('not_available');
    await asAnon(() => call('host_update_session', [gameId, host, 'leaderboard', 0, false, false, false, false]));
    expect(await asServer(() => failure(call('player_reveal_source', [gameId, ann.player.id, ann.token])))).toContain('not_available');
  });

  it('once the question ends, players get the picture with the solution', async () => {
    const qs = await asAnon(() => call('player_get_questions', [gameId, ann.player.id, ann.token]));
    expect(qs[0].image_url).toBe(picture);
  });
});
