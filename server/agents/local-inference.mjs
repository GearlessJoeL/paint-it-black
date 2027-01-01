import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const LOCAL_INFERENCE_TIMEOUT_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Some local Qwen3 servers reject JSON mode and ignore reasoning_effort.
// For a standalone structured turn, use Qwen's non-thinking ChatML prefix.
// Keep chat history and any literal template delimiters on the chat endpoint.
export function qwenCompletion(model, messages) {
  if (!/(?:^|\/)qwen3(?:\.\d+)?(?:-|:|$)/i.test(model) ||
      messages.length !== 2 || messages[0].role !== 'system' || messages[1].role !== 'user' ||
      messages.some(({ content }) => /<\||<\/?think>/i.test(content))) return null;
  const prompt = messages.map(({ role, content }) =>
    '<|im_start|>' + role + '\n' + content.trim() + '<|im_end|>\n').join('') +
    '<|im_start|>assistant\n<think>\n\n</think>\n\n';
  return { model, prompt, stop: ['<|im_end|>'], temperature: 0, max_tokens: 2200 };
}

// A non-streaming model can spend minutes evaluating the prompt before
// returning headers. Extending an AbortSignal alone cannot extend fetch's
// five-minute header timeout. Core HTTP has no such timer and never redirects.
export async function postLocalInference(endpoint, { body, headers, signal, timeoutMs = LOCAL_INFERENCE_TIMEOUT_MS }) {
  const url = new URL(endpoint);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await new Promise((resolve, reject) => {
      const req = request(url, { method: 'POST', headers, signal: combined }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    // Match fetch's redirect: 'error' even if the response body never ends.
    if (response.statusCode >= 300 && response.statusCode < 400) {
      response.destroy();
      throw new TypeError('The local model endpoint returned a redirect.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) throw new RangeError('Local model response exceeds 8 MiB.');
      chunks.push(chunk);
    }
    combined.throwIfAborted();
    return new Response(size ? Buffer.concat(chunks) : null, { status: response.statusCode });
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) {
      throw Object.assign(new Error('Local inference timed out. Check the model queue or choose a faster model.'), {
        code: 'LOCAL_INFERENCE_TIMEOUT',
      });
    }
    // Socket errors can include local addresses. Only expose the reason to
    // the Companion, not the endpoint details in an integration run.
    if (error.code) throw new TypeError('Could not reach the local model endpoint.', { cause: error });
    throw error;
  }
}
