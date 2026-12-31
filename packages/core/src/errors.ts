/** 后续分期能力未实现时抛出的明示错误，不静默假装可用。 */
export class NotImplementedError extends Error {
  readonly feature: string;
  readonly phase: string;
  constructor(feature: string, phase: string) {
    super(`AtlasForge: ${feature} 尚未实现（计划于${phase}），当前版本明示不可用`);
    this.name = "NotImplementedError";
    this.feature = feature;
    this.phase = phase;
  }
}
