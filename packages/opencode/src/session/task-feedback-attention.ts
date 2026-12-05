import type { TaskFeedback } from "@opencode-ai/core/session/task-feedback"

/**
 * Content-free, host-authored Task-lineage attention marker.
 *
 * The Core owner validates direct parent-child identity before this helper is
 * called. Child-authored bodies are never included or promoted to instructions.
 * The marker is not proof the parent model saw it, and starts no new turn.
 */
export function renderTaskFeedbackAttention(taskID: string, attention: TaskFeedback.Attention): string {
  const revisions = attention.findingRevisionIDs ?? []
  if (attention.questionIDs.length === 0 && revisions.length === 0) return ""
  const notice = {
    kind: attention.questionIDs.length > 0
      ? "unanswered_task_child_questions" as const
      : "unacknowledged_task_child_finding_revisions" as const,
    task_id: taskID,
    questionIDs: attention.questionIDs,
    more: attention.more,
    ...(revisions.length > 0 ? {
      findingRevisionIDs: revisions,
      moreFindingRevisions: attention.moreFindingRevisions ?? false,
      revisionState: "not_explicitly_acknowledged" as const,
    } : {}),
    contentTrust: attention.contentTrust,
    next: "For questions, open each exact question via task_feedback(action=get,receiptId=<one_questionID>) then answer and explicitly continue the SAME child. For findingRevisionIDs, open each exact revision and its replyToID predecessor via task_feedback(action=get,receiptId); audit the correction against evidence rather than assuming it is true. A missing explicit acknowledgment does NOT prove the parent never read it. Use task_feedback(action=list) for a broader overview. Neither case starts another child automatically.",
  }
  return "\n<task_feedback_attention>\n" + JSON.stringify(notice) + "\n</task_feedback_attention>"
}
