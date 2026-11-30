/**
 * The request header that says the caller reads HTTP/2 response trailers. Google's front end for Cloud Run forwards a response trailer
 * only to a caller that sends it (gRPC clients always do), so every client of a worker that ends its reply with `x-backlot-status`
 * sends it; without it the worker's clean-finish trailer never arrives and the client refuses a good answer.
 */
export const ACCEPT_TRAILERS_HEADER = { te: "trailers" } as const;
