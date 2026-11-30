// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from './helpers/render';

const fetchFrame = vi.hoisted(() => vi.fn());
vi.mock('@/lib/game-api', () => ({ fetchRevealFrame: fetchFrame }));

import { ServerRevealImage } from '@/components/server-reveal-image';
import type { Question } from '@/lib/supabase';

afterEach(cleanup);
URL.revokeObjectURL = vi.fn();

const q = (type: string) => ({ id: 'q1', type, image_url: null, time_limit_ms: 30000, reveal_config: { step_ms: 2000 } }) as unknown as Question;

describe('server-drawn picture', () => {
  it('shows the frame from the server, zooming out around the focus point', async () => {
    fetchFrame.mockResolvedValue({ url: 'blob:frame1', scaleFrom: 1.5, focusX: 0.2, focusY: 0.8, stepMs: 1000 });
    render(<ServerRevealImage question={q('dezoom')} elapsedMs={0} sessionId="s" playerId="p" />);
    expect(screen.getByText('Loading the picture…')).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:frame1'));
    const img = document.querySelector('img')!;
    expect(img.style.transform).toBe('scale(1.5)');
    expect(img.style.transformOrigin).toBe('20% 80%');
  });

  it('says so when the picture cannot be loaded', async () => {
    fetchFrame.mockReset().mockResolvedValue(null);
    render(<ServerRevealImage question={q('blocky')} elapsedMs={0} sessionId="s" playerId="p" />);
    expect(await screen.findByText('The picture could not be loaded.')).toBeTruthy();
  });
});
