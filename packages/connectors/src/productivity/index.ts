// Productivity connectors (spec §10 "Productivity"). Import `productivityConnectors` into the registry.
import type { Connector } from "@jarvis/core";
import { jiraConnector } from "./jira";
import { linearConnector } from "./linear";
import { notionConnector } from "./notion";
import { todoistConnector } from "./todoist";
import { trelloConnector } from "./trello";

export const productivityConnectors: Connector[] = [notionConnector, linearConnector, todoistConnector, trelloConnector, jiraConnector];

export { notionConnector, normalizeNotionId, blocksToMarkdown, markdownToBlocks, richTextToMarkdown, pageTitle, propertyToText } from "./notion";
export { linearConnector, linearGraphql, shapeIssue as shapeLinearIssue, renderIssues as renderLinearIssues, priorityName as linearPriorityName } from "./linear";
export { todoistConnector, shapeTask as shapeTodoistTask, renderTasks as renderTodoistTasks, priorityLabel as todoistPriorityLabel } from "./todoist";
export { trelloConnector, shapeCard as shapeTrelloCard, renderCards as renderTrelloCards } from "./trello";
export { jiraConnector, adfToText, textToAdf, shapeIssue as shapeJiraIssue, renderIssues as renderJiraIssues } from "./jira";
