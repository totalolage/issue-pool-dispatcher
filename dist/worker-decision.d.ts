/** A worker asks for a decision. Only the authenticated workflow answer can supply one. */
export interface WorkerDecision {
    readonly summary: string;
    readonly question?: string;
    readonly choices?: readonly string[];
    readonly recommendation?: string;
}
export declare function workerQuestion(report: WorkerDecision, canContinue: boolean): {
    question: string;
    body: string;
    choices: (string | {
        value: string;
        requireReason: boolean;
    })[];
    answer(response: {
        choice: string;
        reason?: string;
        answeredBySession?: string;
    }): {
        note?: string;
        question: string;
        answer: string;
    } | null;
};
