import { describe, expect, test } from "bun:test"
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs"
import { createServer } from "./src/server.js"

const clientFor = (endpoint: string) =>
  new SQSClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  })

describe("SQS acceptance", () => {
  test("SendMessageBatch enforces a fixed 1 MiB limit before enqueueing", async () => {
    const server = await createServer()
    const client = clientFor(server.url)
    try {
      const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: "batch-size" }))
      const entries = Array.from({ length: 10 }, (_, index) => ({
        Id: String(index),
        MessageBody: "a".repeat(150_000),
      }))
      const attributed = Array.from({ length: 8 }, (_, index) => ({
        Id: String(index),
        MessageBody: "é".repeat(60_000),
        MessageAttributes: { Blob: { DataType: "Binary", BinaryValue: "AAAA".repeat(4_000) } },
      }))
      for (const Entries of [entries, attributed]) {
        const response = await fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/x-amz-json-1.0",
            "x-amz-target": "AmazonSQS.SendMessageBatch",
          },
          body: JSON.stringify({ QueueUrl, Entries }),
        })
        expect(response.status).toBe(400)
        const body = await response.json()
        expect(body).toEqual({
          __type: "AWS.SimpleQueueService.BatchRequestTooLong",
          message: expect.any(String),
        })
        expect(
          (await client.send(new ReceiveMessageCommand({ QueueUrl }))).Messages,
        ).toBeUndefined()
      }
      await expect(
        client.send(new SendMessageBatchCommand({ QueueUrl, Entries: entries })),
      ).rejects.toMatchObject({ name: "BatchRequestTooLong", $metadata: { httpStatusCode: 400 } })
      expect(
        (await client.send(new SendMessageBatchCommand({ QueueUrl, Entries: entries.slice(0, 6) })))
          .Successful,
      ).toHaveLength(6)

      const { QueueUrl: smallQueue } = await client.send(
        new CreateQueueCommand({
          QueueName: "small-batch-size",
          Attributes: { MaximumMessageSize: "524288" },
        }),
      )
      // Six 150,000-byte bodies plus the final body, 12,000 decoded bytes, and 10 metadata bytes.
      const exactLimit = [
        ...entries.slice(0, 6),
        {
          Id: "edge",
          MessageBody: "a".repeat(136_566),
          MessageAttributes: { Blob: { DataType: "Binary", BinaryValue: new Uint8Array(12_000) } },
        },
      ]
      expect(
        (
          await client.send(
            new SendMessageBatchCommand({ QueueUrl: smallQueue, Entries: exactLimit }),
          )
        ).Successful,
      ).toHaveLength(7)
      const perEntry = await client.send(
        new SendMessageBatchCommand({
          QueueUrl: smallQueue,
          Entries: [{ Id: "too-big", MessageBody: "a".repeat(524_289) }],
        }),
      )
      expect(perEntry.Failed?.[0]).toMatchObject({ Id: "too-big", Code: "InvalidParameterValue" })
    } finally {
      client.destroy()
      await server.close()
    }
  })

  test("FIFO preserves group order and content-based deduplication", async () => {
    const server = await createServer()
    const client = clientFor(server.url)
    try {
      const { QueueUrl } = await client.send(
        new CreateQueueCommand({
          QueueName: "ordered.fifo",
          Attributes: { FifoQueue: "true", ContentBasedDeduplication: "true" },
        }),
      )
      const first = await client.send(
        new SendMessageCommand({ QueueUrl, MessageBody: "first", MessageGroupId: "one" }),
      )
      const duplicate = await client.send(
        new SendMessageCommand({ QueueUrl, MessageBody: "first", MessageGroupId: "one" }),
      )
      await client.send(
        new SendMessageCommand({ QueueUrl, MessageBody: "second", MessageGroupId: "one" }),
      )
      expect(duplicate.MessageId).toBe(first.MessageId)
      const received = (
        await client.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 1 }))
      ).Messages
      expect(received?.map((message) => message.Body)).toEqual(["first"])
      await client.send(
        new DeleteMessageCommand({ QueueUrl, ReceiptHandle: received?.[0]?.ReceiptHandle }),
      )
      expect((await client.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0]?.Body).toBe(
        "second",
      )
    } finally {
      client.destroy()
      await server.close()
    }
  })

  test("redrive moves poison messages to the configured DLQ", async () => {
    const server = await createServer()
    const client = clientFor(server.url)
    try {
      const { QueueUrl: dlqUrl } = await client.send(new CreateQueueCommand({ QueueName: "dead" }))
      const dlqArn = (
        await client.send(
          new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ["QueueArn"] }),
        )
      ).Attributes?.QueueArn
      const { QueueUrl } = await client.send(
        new CreateQueueCommand({
          QueueName: "source",
          Attributes: {
            VisibilityTimeout: "0",
            RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: "2" }),
          },
        }),
      )
      await client.send(new SendMessageCommand({ QueueUrl, MessageBody: "poison" }))
      expect((await client.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0]?.Body).toBe(
        "poison",
      )
      expect((await client.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0]?.Body).toBe(
        "poison",
      )
      expect((await client.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined()
      expect(
        (await client.send(new ReceiveMessageCommand({ QueueUrl: dlqUrl }))).Messages?.[0]?.Body,
      ).toBe("poison")
    } finally {
      client.destroy()
      await server.close()
    }
  })

  test("namespaces isolate queue state", async () => {
    const server = await createServer()
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": "AmazonSQS.CreateQueue",
        "x-mockingbird-namespace": "one",
      },
      body: JSON.stringify({ QueueName: "only-one" }),
    })
    expect(response.status).toBe(200)
    const missing = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": "AmazonSQS.GetQueueUrl",
        "x-mockingbird-namespace": "two",
      },
      body: JSON.stringify({ QueueName: "only-one" }),
    })
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { __type: string }).__type).toContain("NonExistentQueue")
    await server.close()
  })
})
