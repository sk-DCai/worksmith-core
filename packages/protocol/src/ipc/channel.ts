import type { z } from 'zod';

/** Ordinary request/response IPC invocation. */
export interface ChannelDef<Req extends z.ZodTypeAny, Res extends z.ZodTypeAny> {
  readonly kind: 'invoke';
  readonly request: Req;
  readonly response: Res;
}

export interface StreamStateValidator {
  acceptDelivery(input: unknown): { readonly success: boolean; readonly reason?: string };
  acceptControl(input: unknown): { readonly success: boolean; readonly reason?: string };
  snapshot(): { readonly closed: boolean; readonly lifecycle?: unknown };
}

/**
 * Invocation that must transfer exactly one dedicated MessagePort with the
 * successful response. Port messages use independent schemas in both directions.
 */
export interface StreamChannelDef<
  Req extends z.ZodTypeAny,
  Res extends z.ZodTypeAny,
  Delivery extends z.ZodTypeAny,
  Control extends z.ZodTypeAny,
  Exchange extends z.ZodTypeAny,
  Checkpoint extends z.ZodTypeAny,
  StateValidator extends StreamStateValidator,
> {
  readonly kind: 'message-port';
  readonly transferredPorts: 1;
  readonly lifecycle: 'run-envelope-v1';
  readonly request: Req;
  readonly response: Res;
  readonly delivery: Delivery;
  readonly control: Control;
  /** Correlates the invoke request with successful transferred-port setup. */
  readonly exchange: Exchange;
  /** Validates retained client/server lifecycle state used for reconnect. */
  readonly checkpoint: Checkpoint;
  /** Builds the receiver's stateful delivery/control validator after setup. */
  readonly createStateValidator: (
    exchange: z.infer<Exchange>,
    checkpoint?: z.infer<Checkpoint>
  ) => StateValidator;
}

/** Helper that preserves literal schema types when declaring an invoke channel. */
export const defineChannel = <Req extends z.ZodTypeAny, Res extends z.ZodTypeAny>(def: {
  readonly request: Req;
  readonly response: Res;
}): ChannelDef<Req, Res> => ({ kind: 'invoke', ...def });

export const defineStreamChannel = <
  Req extends z.ZodTypeAny,
  Res extends z.ZodTypeAny,
  Delivery extends z.ZodTypeAny,
  Control extends z.ZodTypeAny,
  Exchange extends z.ZodTypeAny,
  Checkpoint extends z.ZodTypeAny,
  StateValidator extends StreamStateValidator,
>(def: {
  readonly request: Req;
  readonly response: Res;
  readonly delivery: Delivery;
  readonly control: Control;
  readonly exchange: Exchange;
  readonly checkpoint: Checkpoint;
  readonly createStateValidator: (
    exchange: z.infer<Exchange>,
    checkpoint?: z.infer<Checkpoint>
  ) => StateValidator;
}): StreamChannelDef<Req, Res, Delivery, Control, Exchange, Checkpoint, StateValidator> => ({
  kind: 'message-port',
  transferredPorts: 1,
  lifecycle: 'run-envelope-v1',
  ...def,
});

export interface AnyStreamChannelDef {
  readonly kind: 'message-port';
  readonly transferredPorts: 1;
  readonly lifecycle: 'run-envelope-v1';
  readonly request: z.ZodTypeAny;
  readonly response: z.ZodTypeAny;
  readonly delivery: z.ZodTypeAny;
  readonly control: z.ZodTypeAny;
  readonly exchange: z.ZodTypeAny;
  readonly checkpoint: z.ZodTypeAny;
  readonly createStateValidator: (...args: never[]) => StreamStateValidator;
}

export type AnyChannelDef = ChannelDef<z.ZodTypeAny, z.ZodTypeAny> | AnyStreamChannelDef;

export type ChannelRequest<C> = C extends { readonly request: infer Req extends z.ZodTypeAny }
  ? z.infer<Req>
  : never;

export type ChannelResponse<C> = C extends { readonly response: infer Res extends z.ZodTypeAny }
  ? z.infer<Res>
  : never;

export type ChannelDelivery<C> = C extends {
  readonly delivery: infer Delivery extends z.ZodTypeAny;
}
  ? z.infer<Delivery>
  : never;

export type ChannelControl<C> = C extends {
  readonly control: infer Control extends z.ZodTypeAny;
}
  ? z.infer<Control>
  : never;

export type ChannelExchange<C> = C extends {
  readonly exchange: infer Exchange extends z.ZodTypeAny;
}
  ? z.infer<Exchange>
  : never;

export type ChannelCheckpoint<C> = C extends {
  readonly checkpoint: infer Checkpoint extends z.ZodTypeAny;
}
  ? z.infer<Checkpoint>
  : never;

export type ChannelStateValidator<C> = C extends {
  readonly createStateValidator: (...args: never[]) => infer Validator;
}
  ? Validator
  : never;
