/**
 * Where one run's oversized tool outputs are written in full (L2-4).
 *
 * The host answers a directory it has created and checked — production answers
 * `<agent workspace>/work/.worksmith/outputs/<task id>/` — and the spill store
 * writes `<call id>.<ext>` inside it. The folder sits in the agent's granted
 * workspace, so the model can read an output back with `fs.read`. Absent, tool
 * results are still bounded and their pointer says nothing was kept.
 */
export interface ToolOutputsPort {
  directoryFor(input: {
    readonly agentId: string;
    /** The task the run belongs to; the run id names the folder when absent. */
    readonly taskId?: string;
    readonly runId: string;
  }): Promise<string>;
}
