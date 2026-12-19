// @octomerge/api: Octomerge's TypeScript client, @ricsam/r5d-api's public entry, with Octomerge's names for its
// exports named after r5dctl (OctomergeClient for R5dctlClient, and so on), generated from its exports.
"use strict";
const api = require("@ricsam/r5d-api");
const names = {
  OCTOMERGE_BRANCH_CHOICES: "R5DCTL_BRANCH_CHOICES",
  OCTOMERGE_CHOICE_REFUSAL_CODES: "R5DCTL_CHOICE_REFUSAL_CODES",
  OCTOMERGE_GROUP_CHOICES: "R5DCTL_GROUP_CHOICES",
  OCTOMERGE_PARENT_CHOICES: "R5DCTL_PARENT_CHOICES",
  OCTOMERGE_SESSION_DRAFTS_MAX: "R5DCTL_SESSION_DRAFTS_MAX",
  OCTOMERGE_SESSION_DRAFT_MAX_CHARS: "R5DCTL_SESSION_DRAFT_MAX_CHARS",
  OCTOMERGE_STOP_REASON_MAX_CHARS: "R5DCTL_STOP_REASON_MAX_CHARS",
  OCTOMERGE_SUBAGENT_CHOICES: "R5DCTL_SUBAGENT_CHOICES",
  OctomergeAccountInstructionsError: "R5dctlAccountInstructionsError",
  OctomergeApiError: "R5dctlApiError",
  OctomergeClient: "R5dctlClient",
  OctomergeProjectInstructionsError: "R5dctlProjectInstructionsError",
  OctomergeTeamEventsTruncatedError: "R5dctlTeamEventsTruncatedError",
  isOctomergeOperationQueued: "isR5dctlOperationQueued",
  octomergeAnswerLost: "r5dctlAnswerLost",
  octomergeChoiceRefusal: "r5dctlChoiceRefusal",
  octomergeErrorCode: "r5dctlErrorCode",
};
const entry = { ...api };
for (const [name, original] of Object.entries(names)) entry[name] = api[original];
module.exports = entry;
