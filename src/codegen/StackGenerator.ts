import type {
  ApplicationGenerator,
  GenerationInput,
} from "../application/ports.js";
import type { ProcessModel } from "../contracts/processModel.js";
import type {
  GenerationResult,
  Stack,
  UiBacklogItem,
} from "../contracts/project.js";
import type { FdeaError, Result } from "../domain/result.js";

/** Routes generation to the generator of the chosen stack. */
export class StackGenerator implements ApplicationGenerator {
  constructor(
    private readonly generators: Readonly<Record<Stack, ApplicationGenerator>>,
  ) {}

  generate(
    input: GenerationInput,
  ): Promise<Result<GenerationResult, FdeaError>> {
    return this.generators[input.stack].generate(input);
  }

  backlog(model: ProcessModel, stack: Stack): readonly UiBacklogItem[] {
    return this.generators[stack].backlog(model, stack);
  }
}
