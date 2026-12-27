export interface SignalingSocket {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
}

export type SignalingSocketConstructor = new (
  url: string,
  protocols?: string | string[],
) => SignalingSocket;

export type SignalingTopic = 'presence' | `peer/${string}`;
export type SignalingReceiver = (topic: SignalingTopic, payload: string) => void;

export interface SignalingEndpoint {
  url: string;
  connected: boolean;
  /** The server has confirmed the subscription. */
  subscribed: boolean;
}

export interface PublishOptions {
  /** Limit the initial announcement to the endpoint that just came online. */
  endpoint?: string;
  /** A last goodbye need not wait for subscription confirmation. */
  immediate?: boolean;
}

/** Drivers route opaque envelopes. Register subscriptions before opening the endpoints. */
export interface SignalingTransportAdapter {
  subscribe(topic: SignalingTopic, receive: SignalingReceiver): void;
  connect(urls: readonly string[]): void;
  publish(topic: SignalingTopic, payload: string, options?: PublishOptions): void;
  getStatus(): SignalingEndpoint[];
  recover?(networkChanged: boolean): void;
  close(): void;
}
