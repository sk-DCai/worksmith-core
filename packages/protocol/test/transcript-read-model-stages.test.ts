import { describe, expect, it } from 'vitest';
import {
  TRANSCRIPT_READ_MODEL_DEFAULTS,
  TRANSCRIPT_READ_MODEL_ENV,
  TRANSCRIPT_READ_MODEL_NONE,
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
 * What is being pinned is not the parser, it is the two remaining renderer
 * ORDERS after W1c retired the model-history rollback: C-34's visible cutover
 * order and C-35's rollback as that order reversed.
 */

describe('the transcript reader cutover flag', () => {
  it("names C-34's remaining visible stages in cutover order", () => {
    expect(TRANSCRIPT_READ_MODEL_STAGES).toEqual(['renderers', 'room-preview', 'consumers']);
  });

  it("derives C-35's rollback order by reversing the cutover order", () => {
    expect(TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER).toEqual([
      'consumers',
      'room-preview',
      'renderers',
    ]);
    expect([...TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER].reverse()).toEqual([
      ...TRANSCRIPT_READ_MODEL_STAGES,
    ]);
  });

  it('ships with visible stages 1 and 2 ON, and stage 3 OFF', () => {
    expect(TRANSCRIPT_READ_MODEL_DEFAULTS).toEqual({
      renderers: true,
      'room-preview': true,
      consumers: false,
    });
    expect(transcriptReadModelStages(undefined)).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    expect(transcriptReadModelStagesFromEnvironment({})).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    // An EMPTY value is unset, not off: an exported-but-blank variable must not
    // read as a rollback nobody asked for.
    expect(transcriptReadModelStages('')).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
    expect(transcriptReadModelStages('   ')).toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it('keeps NONE meaning every stage off, now that the default is not', () => {
    expect(TRANSCRIPT_READ_MODEL_NONE).toEqual({
      renderers: false,
      'room-preview': false,
      consumers: false,
    });
    expect(TRANSCRIPT_READ_MODEL_NONE).not.toEqual(TRANSCRIPT_READ_MODEL_DEFAULTS);
  });

  it('enables exactly the stages named, and nothing near them', () => {
    expect(transcriptReadModelStages('renderers')).toEqual({
      renderers: true,
      'room-preview': false,
      consumers: false,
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
    });
    expect(transcriptReadModelStages('through:load-history')).toEqual(TRANSCRIPT_READ_MODEL_NONE);
  });

  it('rolls the remaining visible stages back in reverse order', () => {
    const cutOver = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:consumers',
    });
    expect(cutOver.consumers).toBe(true);

    const [first, second] = TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER;
    const afterFirstStep = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:room-preview',
    });
    expect(first).toBe('consumers');
    expect(afterFirstStep.consumers).toBe(false);
    expect(afterFirstStep['room-preview']).toBe(true);

    const afterSecondStep = transcriptReadModelStagesFromEnvironment({
      [TRANSCRIPT_READ_MODEL_ENV]: 'through:renderers',
    });
    expect(second).toBe('room-preview');
    expect(afterSecondStep['room-preview']).toBe(false);
    expect(afterSecondStep.renderers).toBe(true);

    expect(
      transcriptReadModelStagesFromEnvironment({ [TRANSCRIPT_READ_MODEL_ENV]: 'none' })
    ).toEqual(TRANSCRIPT_READ_MODEL_NONE);
  });

  it.each(['none', 'off', 'no', 'false', '0'])('reads %o as every stage off', (value) => {
    expect(transcriptReadModelStages(value)).toEqual(TRANSCRIPT_READ_MODEL_NONE);
  });

  it('turns nothing on for a token it does not recognise', () => {
    // A typo does not inherit the shipped default: an explicit value states the
    // WHOLE position, and failing closed is the direction this flag is trusted in.
    expect(transcriptReadModelStages('renderes')).toEqual(TRANSCRIPT_READ_MODEL_NONE);
    expect(transcriptReadModelStages('through:everything')).toEqual(TRANSCRIPT_READ_MODEL_NONE);
    // An off-token anywhere wins outright: a switch whose job is to stop must
    // stop even when somebody typed both halves of their mind into it.
    expect(transcriptReadModelStages('all,none')).toEqual(TRANSCRIPT_READ_MODEL_NONE);
  });

  it('round-trips through the renderer handshake main stamps', () => {
    const stages = transcriptReadModelStages('through:consumers');
    const value = transcriptReadModelSearchValue(stages);

    expect(value).toBe('renderers,room-preview,consumers');
    expect(
      transcriptReadModelStagesFromSearch(`?${TRANSCRIPT_READ_MODEL_QUERY_PARAM}=${value}`)
    ).toEqual(stages);
    // Beside another parameter, and behind a percent-encoded comma, because the
    // document also carries the window-controls handshake and a URL builder may encode.
    expect(
      transcriptReadModelStagesFromSearch(
        `?windowControls=inset&${TRANSCRIPT_READ_MODEL_QUERY_PARAM}=renderers%2Cconsumers`
      )
    ).toMatchObject({ renderers: true, consumers: true, 'room-preview': false });
  });

  it('stamps the shipped stages, and adds no parameter when none are on', () => {
    expect(transcriptReadModelSearchValue(TRANSCRIPT_READ_MODEL_DEFAULTS)).toBe(
      'renderers,room-preview'
    );
    expect(transcriptReadModelSearchValue(TRANSCRIPT_READ_MODEL_NONE)).toBe('');
    // An ABSENT parameter is a rolled-back renderer, not a defaulted one: main
    // stamps what it resolved, so nothing to stamp means every stage is off and
    // the renderer must read it that way rather than re-defaulting on its own.
    expect(transcriptReadModelStagesFromSearch('?windowControls=inset')).toEqual(
      TRANSCRIPT_READ_MODEL_NONE
    );
  });
});
