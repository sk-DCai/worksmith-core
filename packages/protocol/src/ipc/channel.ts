import type { z } from 'zod';

/**
 * A single typed IPC channel: request and response schemas.
 * Both ends parse (ARCHITECTURE.md §6): the renderer validates responses,
 * main/agent validate requests. Trusted fields are stamped server-side
 * *after* parsing renderer input.
 */
export interface ChannelDef<Req extends z.ZodTypeAny, Res extends z.ZodTypeAny> {
  readonly request: Req;
  readonly response: Res;
}

/** Helper that preserves literal schema types when declaring a channel. */
export const defineChannel = <Req extends z.ZodTypeAny, Res extends z.ZodTypeAny>(
  def: ChannelDef<Req, Res>
): ChannelDef<Req, Res> => def;

/** Infer the parsed request payload type for a channel. */
export type ChannelRequest<C> =
  C extends ChannelDef<infer Req, z.ZodTypeAny> ? z.infer<Req> : never;

/** Infer the parsed response payload type for a channel. */
export type ChannelResponse<C> =
  C extends ChannelDef<z.ZodTypeAny, infer Res> ? z.infer<Res> : never;
