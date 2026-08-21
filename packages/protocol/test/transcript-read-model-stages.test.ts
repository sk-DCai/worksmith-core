import { describe, expect, it } from 'vitest';
import {
  TRANSCRIPT_READ_MODEL_DEFAULTS,
  TRANSCRIPT_READ_MODEL_ENV,
  TRANSCRIPT_READ_MODEL_QUERY_PARAM,
  TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER,
  TRANSCRIPT_READ_MODEL_STAGES,
  transcriptReadModelSearchValue,
  transcriptReadModelStages,
  transcriptReadModelStagesFromEnvironment,
  transcriptReadModelStagesFromSearch,
} from '../src/index.js';

/**
 * The reader cutover flag (transcript RFC C-34, C-35).
 *
 * What is being pinned is not the parser, it is the two ORDERS: C-34's cutover
 * order with `loadHistory` last, and C-35's rollback as that order reversed,
 * `loadHistory` first — both expressible by changing one environment value and
 * restarting, with no code change anywhere.
 */

describe('the transcript reader cutover flag', () => {
  it("names C-34's four stages, in cutover order, loadHistory last", () => {
    expect(TRANSCRIPT_READ_MODEL_STAGES).toEqual([
      'renderers',
      'room-preview',
      'consumers',
      'load-history',
    ]);
  });

  it("derives C-35's rollback order by reversing the cutover order", () => {
    expect(TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER).toEqual([
      'load-history',
      'consumers',
      'room-preview',
      'renderers',
    ]);
    expect([...TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER].reverse()).toEqual([
      ...TRANSCRIPT_READ_MODEL_STAGES,
    ]);
  });

  it('ships with every stage OFF', () => {
    expect(TRANSCRIPT_READ_MODEL_DEFAULTS).toEqual({
      renderers: false,
      'room-preview': false,
      consumers: false,
      'load-history': false,
    });
    expect(transcriptReadModelStages(undefined)).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    expect(transcriptReadModelStagesFromEnvironment({})).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it('enables exactly the stages named, and nothing near them', () => {
    expect(transcriptReadModelStages('renderers')).toEqual({
      renderers: true,
      'room-preview': false,
      consumers: false,
      'load-history': false,
    });
    expect(transcriptReadModelStages('renderers, consumers')).toMatchObject({
      renderers: true,
      consumers: true,
      'room-preview': false,
    });
  });

  it('walks the cutover forward one token at a time with `through:`', () => {
    expect(transcriptReadModelStages('through:renderers')).toMatchObject({
      renderers: true,
      'room-preview': false,
    });
    expect(transcriptReadModelStages('through:consumers')).toEqual({
      renderers: true,
      'room-preview': true,
      consumers: true,
      'load-history': false,
    });
    expect(transcriptReadModelStages('through:load-history')).toEqual(
      transcriptReadModelStages('all')
    );
  });

  it('rolls back in reverse order without touching a line of code', () => {
    // The bake gate is live: everything is cut over.
    const cutOver = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:load-history',
    });
    expect(cutOver['load-history']).toBe(true);

    // Something is wrong with the model's context. C-35's first rollback step is
    // `loadHistory`, and it is one edit to one variable.
    const [first, second] = TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER;
    const afterFirstStep = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:consumers',
    });
    expect(first).toBe('load-history');
    expect(afterFirstStep['load-history']).toBe(false);
    expect(afterFirstStep.consumers).toBe(true);

    const afterSecondStep = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:room-preview',
    });
    expect(second).toBe('consumers');
    expect(afterSecondStep.consumers).toBe(false);
    expect(afterSecondStep['room-preview']).toBe(true);

    expect(
      transcriptReadModelStagesFromEnvironment({ [TRANSCRIPT_READ_MODEL_ENV]: 'none' })
    ).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it.each([
    'none',
    'off',
    'no',
    'false',
    '0',
    '',
    '   ',
  ])('reads %o as every stage off', (value) => {
    expect(transcriptReadModelStages(value)).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it('turns nothing on for a token it does not recognise', () => {
    expect(transcriptReadModelStages('renderes')).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    expect(transcriptReadModelStages('through:everything')).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    // An off-token anywhere wins outright: a switch whose job is to stop must
    // stop even when somebody typed both halves of their mind into it.
    expect(transcriptReadModelStages('all,none')).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it('round-trips through the renderer handshake main stamps', () => {
    const stages = transcriptReadModelStages('through:consumers');
    const value = transcriptReadModelSearchValue(stages);

    expect(value).toBe('renderers,room-preview,consumers');
    expect(
      transcriptReadModelStagesFromSearch(`?${TRANSCRIPT_READ_MODEL_QUERY_PARAM}=${value}`)
    ).toEqual(stages);
    // Beside another parameter, and behind a percent-encoded comma, because the
    // document also carries the vibrancy handshake and a URL builder may encode.
    expect(
      transcriptReadModelStagesFromSearch(
        `?vibrancy=1&${TRANSCRIPT_READ_MODEL_QUERY_PARAM}=renderers%2Cconsumers`
      )
    ).toMatchObject({ renderers: true, consumers: true, 'room-preview': false });
  });

  it('adds no parameter at all while every stage is off', () => {
    expect(transcriptReadModelSearchValue(TRANSCRIPT_READ_MODEL_DEFAULTS)).toBe('');
    // Which the renderer then reads as the same "off" an explicit `none` gives.
    expect(transcriptReadModelStagesFromSearch('?vibrancy=1')).toEqual(
      TRANSCRIPT_READ_MODEL_DEFAULTS
    );
  });
});
