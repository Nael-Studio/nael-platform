import {
  GraphQLError,
  Kind,
  NoSchemaIntrospectionCustomRule,
  specifiedRules,
  type ASTVisitor,
  type DefinitionNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
} from 'graphql';

/** Default maximum selection depth per operation. */
export const DEFAULT_MAX_QUERY_DEPTH = 15;
/** Default maximum number of aliased fields per document. */
export const DEFAULT_MAX_QUERY_ALIASES = 30;

const fragmentsOf = (definitions: readonly DefinitionNode[]) => {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }
  return fragments;
};

/**
 * Rejects operations whose field nesting exceeds `maxDepth`, following
 * fragment spreads and inline fragments. Introspection fields (`__schema`,
 * `__type`) are not counted; introspection is controlled separately.
 */
export const createDepthLimitRule =
  (maxDepth: number): ValidationRule =>
  (context: ValidationContext): ASTVisitor => {
    const fragments = fragmentsOf(context.getDocument().definitions);

    const depthOf = (selectionSet: SelectionSetNode, visited: Set<string>): number => {
      let deepest = 0;
      for (const selection of selectionSet.selections) {
        if (selection.kind === Kind.FIELD) {
          if (selection.name.value.startsWith('__')) {
            continue;
          }
          const childDepth = selection.selectionSet ? depthOf(selection.selectionSet, visited) : 0;
          deepest = Math.max(deepest, 1 + childDepth);
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
          deepest = Math.max(deepest, depthOf(selection.selectionSet, visited));
        } else {
          const name = selection.name.value;
          const fragment = fragments.get(name);
          // A cyclic spread is reported by NoFragmentCyclesRule; don't recurse.
          if (fragment && !visited.has(name)) {
            const next = new Set(visited).add(name);
            deepest = Math.max(deepest, depthOf(fragment.selectionSet, next));
          }
        }
        if (deepest > maxDepth) {
          return deepest;
        }
      }
      return deepest;
    };

    return {
      OperationDefinition(node) {
        const depth = depthOf(node.selectionSet, new Set());
        if (depth > maxDepth) {
          context.reportError(
            new GraphQLError(
              `Operation ${node.name ? `"${node.name.value}" ` : ''}exceeds the maximum query depth of ${maxDepth}.`,
              { nodes: [node], extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } },
            ),
          );
        }
      },
    };
  };

/**
 * Rejects documents with more than `maxAliases` aliased fields, which would
 * otherwise let one request fan out into the same resolver many times.
 */
export const createAliasLimitRule =
  (maxAliases: number): ValidationRule =>
  (context: ValidationContext): ASTVisitor => {
    let aliases = 0;
    let reported = false;
    return {
      Field(node) {
        if (!node.alias) {
          return;
        }
        aliases += 1;
        if (aliases > maxAliases && !reported) {
          reported = true;
          context.reportError(
            new GraphQLError(`Document exceeds the maximum of ${maxAliases} aliased fields.`, {
              nodes: [node],
              extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
            }),
          );
        }
      },
    };
  };

export interface GraphqlQueryLimitOptions {
  /** Max selection depth per operation. Defaults to 15; `false` disables. */
  maxDepth?: number | false;
  /** Max aliased fields per document. Defaults to 30; `false` disables. */
  maxAliases?: number | false;
  /** Allow schema introspection. */
  introspection: boolean;
  /** Extra rules appended after the built-in ones. */
  validationRules?: ValidationRule[];
}

/**
 * The framework's validation rules (depth, aliases, extra rules), excluding
 * GraphQL's specified rules. Apollo adds the specified rules itself and handles
 * introspection through its own `introspection` option.
 */
export const buildQueryLimitRules = (options: GraphqlQueryLimitOptions): ValidationRule[] => {
  const rules: ValidationRule[] = [];
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_QUERY_DEPTH;
  const maxAliases = options.maxAliases ?? DEFAULT_MAX_QUERY_ALIASES;
  if (maxDepth !== false) {
    rules.push(createDepthLimitRule(maxDepth));
  }
  if (maxAliases !== false) {
    rules.push(createAliasLimitRule(maxAliases));
  }
  rules.push(...(options.validationRules ?? []));
  return rules;
};

/**
 * Full rule set for transports that validate on their own (graphql-ws), so they
 * enforce the same limits and introspection setting as Apollo over HTTP.
 */
export const buildTransportValidationRules = (options: GraphqlQueryLimitOptions): ValidationRule[] => [
  ...specifiedRules,
  ...(options.introspection ? [] : [NoSchemaIntrospectionCustomRule]),
  ...buildQueryLimitRules(options),
];
