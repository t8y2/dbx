import { apiUrl } from "@/lib/common/webPath";

type WebAppEvent = "connection-liveness" | "connection-idle-closed" | "ssh-prompt";
type StreamStatus = { onOpen: () => void; onError: () => void };

let eventSource: EventSource | undefined;
let subscriberCount = 0;

/** Keep one HTTP connection per page for the app's global notifications. */
export function subscribeWebAppEvent(type: WebAppEvent, onMessage: (data: string) => void, status?: StreamStatus): () => void {
  const source = (eventSource ??= new EventSource(apiUrl("/api/events")));
  const listener = (event: Event) => onMessage((event as MessageEvent<string>).data);
  source.addEventListener(type, listener);
  subscriberCount++;

  if (status) {
    source.addEventListener("open", status.onOpen);
    source.addEventListener("error", status.onError);
    if (source.readyState === EventSource.OPEN) status.onOpen();
  }

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    source.removeEventListener(type, listener);
    if (status) {
      source.removeEventListener("open", status.onOpen);
      source.removeEventListener("error", status.onError);
    }
    if (--subscriberCount === 0) {
      source.close();
      eventSource = undefined;
    }
  };
}
