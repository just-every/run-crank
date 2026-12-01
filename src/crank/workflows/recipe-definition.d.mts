export declare const REFERENCE_CODE_RECIPE: 'normalize-reference-code';
export declare const REFERENCE_CODE_NAME: string;
export declare const REFERENCE_CODE_RELEASES: readonly string[];
export declare const STARTER_SAMPLE_PREFIX: 'starter-recipe:';
export declare function referenceCodeRecipe(release: unknown): {
  format: 'crank.pure-recipe.v1';
  name: string;
  release: string;
  connector_requirements: [];
  definition: {
    inputs: Record<string, string>;
    outputs: Record<string, string>;
    steps: { id: string; fn: string; input: Record<string, unknown> }[];
    result: Record<string, unknown>;
  };
  samples: [{ input: Record<string, unknown>; output: Record<string, unknown> }];
} | null;
export declare function validatePureRecipe(value: unknown): void;
