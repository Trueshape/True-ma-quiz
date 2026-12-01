// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { cleanup, render, screen } from './helpers/render';
import { fireEvent } from '@testing-library/dom';

const data = vi.hoisted(() => {
  const base = {
    type: 'mc', options: ['a', 'b', 'c'], correct_index: 0, image_url: null, video_url: null, video_start_ms: 0, video_hidden: false,
    video_volume: 1, audio_volume: 0.5, audio_hidden: false, time_limit_ms: 30000, slider_min: null, slider_max: null, slider_answer: null,
    reorder_correct_order: null, reorder_item_images: null, open_answers: null, points_value: 1000, info_image_position: 'top',
    reveal_config: null, points_decay_start_ms: null, shuffle_options: false, solution_image_url: null, correct_indices: null,
  };
  return {
    quiz: { id: 'quiz1', title: 'Quiz', description: null, cover_image_url: null, tags: [] },
    questions: [
      { ...base, id: 'q1', position: 0, prompt: 'Prima', audio_url: 'https://x.test/a.mp3', audio_start_ms: 0 },
      { ...base, id: 'q2', position: 1, prompt: 'Seconda', audio_url: 'https://x.test/b.mp3', audio_start_ms: 90000 },
    ],
    router: { push: () => {} },
    toast: { toast: () => {} },
  };
});

vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'quiz1' }), useRouter: () => data.router }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));
vi.mock('@/lib/supabase', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@/lib/supabase');
  const result = (value: unknown) => {
    const chain: any = {
      eq: () => chain,
      order: () => Promise.resolve({ data: value }),
      maybeSingle: () => Promise.resolve({ data: value }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: [] }).then(ok),
    };
    return chain;
  };
  return {
    ...real,
    getGuestSession: () => ({ nickname: 'Guest', quizIds: ['quiz1'], quizTokens: {} }),
    supabase: {
      auth: { getSession: () => Promise.resolve({ data: { session: null } }) },
      from: (table: string) => ({ select: () => result(table === 'quizzes' ? data.quiz : data.questions) }),
    },
  };
});
vi.mock('@/lib/game-api', () => ({ saveQuiz: vi.fn(), getQuizStats: vi.fn() }));
vi.mock('@/components/header-controls', () => ({ HeaderBack: () => null, HeaderEnd: () => null }));
vi.mock('@/components/game-stats', () => ({ QuizStatsCard: () => null }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => data.toast }));

import QuizEditorPage from '@/app/dashboard/[id]/page';

afterEach(cleanup);

const startFields = () => (screen.getAllByPlaceholderText('00:00') as HTMLInputElement[]).map((i) => i.value);

describe('editor question cards', () => {
  it('a duplicated question shows its own start time, not the one of the card that was there before', async () => {
    const user = userEvent.setup();
    render(<QuizEditorPage />);
    await screen.findByDisplayValue('Seconda');
    expect(startFields()).toEqual(['00:00', '01:30']);
    await user.click(screen.getAllByRole('button', { name: 'Duplicate question' })[0]);
    expect(startFields()).toEqual(['00:00', '00:00', '01:30']);
  });

  it('deleting a question keeps each start time with its question', async () => {
    const user = userEvent.setup();
    render(<QuizEditorPage />);
    await screen.findByDisplayValue('Seconda');
    await user.click(screen.getAllByRole('button', { name: 'Delete question' })[0]);
    expect(startFields()).toEqual(['01:30']);
  });
});

describe('moving questions', () => {
  const prompts = () => (screen.getAllByPlaceholderText(/Type your question/) as HTMLInputElement[]).map((i) => i.value);
  const dataTransfer = { setData: () => {}, getData: () => '', setDragImage: () => {}, effectAllowed: '', dropEffect: '' };

  it('dragging a question by its handle onto another moves it there', async () => {
    render(<QuizEditorPage />);
    await screen.findByDisplayValue('Seconda');
    expect(prompts()).toEqual(['Prima', 'Seconda']);
    const handle = screen.getAllByRole('button', { name: 'Drag to move the question' })[0];
    const target = screen.getAllByTestId('question-card')[1];
    fireEvent.dragStart(handle, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    fireEvent.dragEnd(handle, { dataTransfer });
    expect(prompts()).toEqual(['Seconda', 'Prima']);
  });

  it('the arrows still move a question up and down', async () => {
    const user = userEvent.setup();
    render(<QuizEditorPage />);
    await screen.findByDisplayValue('Seconda');
    await user.click(screen.getAllByRole('button', { name: 'Move question down' })[0]);
    expect(prompts()).toEqual(['Seconda', 'Prima']);
    await user.click(screen.getAllByRole('button', { name: 'Move question up' })[1]);
    expect(prompts()).toEqual(['Prima', 'Seconda']);
  });
});
