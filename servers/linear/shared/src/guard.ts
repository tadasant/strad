/**
 * What `query_graphql` and `mutate_graphql` will send.
 *
 * THE READ-ONLY PROMISE RESTS HERE. A slug is made read-only by allowing the
 * query tool and not the mutation tool, and the app's token can write whatever
 * its scopes allow. So the query tool parses the whole document and refuses it
 * if ANY operation in it is not a query, whichever one `operation_name` picks:
 * a mutation parked beside a query is still a document that can write.
 *
 * WHAT IS SENT IS WHAT WAS CHECKED. The request carries the document printed
 * back from the parsed tree, not the caller's text, so nothing Linear's parser
 * might read differently from this one ever reaches it.
 */
import { Kind, parse, print, visit, type DocumentNode, type OperationDefinitionNode } from "graphql";
import { InputError } from "./errors.js";

export const MAX_DOCUMENT_CHARS = 100_000;
const MAX_TOKENS = 20_000;
/** Far past any query Linear's complexity limit lets run. */
const MAX_DEPTH = 50;

export interface CheckedDocument {
  document: string;
  operationName?: string;
}

function parseDocument(source: string): { ast: DocumentNode; operations: OperationDefinitionNode[] } {
  if (source.length > MAX_DOCUMENT_CHARS) {
    throw new InputError(`The document is over ${MAX_DOCUMENT_CHARS} characters.`);
  }
  let ast: DocumentNode;
  try {
    ast = parse(source, { noLocation: true, maxTokens: MAX_TOKENS });
  } catch (err) {
    throw new InputError(`The document is not valid GraphQL: ${err instanceof Error ? err.message : String(err)}`);
  }
  const operations: OperationDefinitionNode[] = [];
  for (const def of ast.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) operations.push(def);
    else if (def.kind !== Kind.FRAGMENT_DEFINITION) {
      throw new InputError("Only operations and fragments can be sent; the document defines schema types.");
    }
  }
  if (operations.length === 0) throw new InputError("The document contains no operation.");
  return { ast: printable(ast), operations };
}

/**
 * The same document, bounded once printed. The printer indents every line by
 * its depth, and a block string can be nothing but lines, so a small document
 * nested deep enough would print to hundreds of megabytes in a process that
 * every other server shares.
 */
function printable(ast: DocumentNode): DocumentNode {
  let depth = 0;
  return visit(ast, {
    SelectionSet: {
      enter: () => {
        if (++depth > MAX_DEPTH) throw new InputError(`The document nests more than ${MAX_DEPTH} levels deep.`);
      },
      leave: () => {
        depth--;
      },
    },
    StringValue: (node) => (node.block ? { ...node, block: false } : undefined),
  });
}

function select(
  ast: DocumentNode,
  operations: OperationDefinitionNode[],
  operationName: string | undefined,
): CheckedDocument {
  if (operationName !== undefined) {
    if (!operations.some((o) => o.name?.value === operationName)) {
      throw new InputError(`The document has no operation named "${operationName}".`);
    }
  } else if (operations.length > 1) {
    throw new InputError("The document has several operations; name the one to run in operation_name.");
  }
  return { document: print(ast), ...(operationName !== undefined ? { operationName } : {}) };
}

export function checkQuery(source: string, operationName?: string): CheckedDocument {
  const { ast, operations } = parseDocument(source);
  const other = operations.find((o) => o.operation !== "query");
  if (other) {
    throw new InputError(
      `Refused: the document contains a ${other.operation}` +
        `${other.name ? ` ("${other.name.value}")` : ""}. query_graphql only sends documents in which every ` +
        "operation is a query. Mutations go through mutate_graphql, on a slug that allows it.",
    );
  }
  return select(ast, operations, operationName);
}

export function checkMutation(source: string, operationName?: string): CheckedDocument {
  const { ast, operations } = parseDocument(source);
  const other = operations.find((o) => o.operation !== "mutation");
  if (other) {
    throw new InputError(
      `Refused: the document contains a ${other.operation}. mutate_graphql only sends mutations; ` +
        "reads go through query_graphql.",
    );
  }
  return select(ast, operations, operationName);
}
