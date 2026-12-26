# A queue, or jobs that take minutes

```python
import asyncio
import jobs  # your queue: submit(text) -> id, status(id) -> dict, cancel(id)


async def handle(turn: Turn):
    submit = asyncio.ensure_future(jobs.submit(turn.text))
    try:
        job = await asyncio.shield(submit)  # a cancel may come before the job has its id
        while (status := await jobs.status(job))["state"] in ("queued", "running"):
            turn.progress(f"{status['state']}, {status['percent']} %")
            await asyncio.sleep(1)
    except asyncio.CancelledError:
        await jobs.cancel(await submit)
        raise
    return done(status["result"]) if status["state"] == "finished" else failed(status["error"])
```

- **A cancel during the submit.** Without `shield`, the cancel ends the wait, the queue still takes the job, and nobody has its id. Some services give the id only after the first step, seconds later. Test it: cancel at once, and look whether the job runs.
- If the work goes on for a while after `jobs.cancel`, read the status until it has ended, and only then `raise`: until then the runtime keeps the conversation busy. In TypeScript do not give `turn.signal` to the submit, see [HTTP service](http-service.md#a-run-that-you-start-and-then-ask-for).
- Set `A2A_TASK_SECONDS` above the longest job, waiting in the queue included.
- The task is lost when the adapter restarts, while the job goes on. If that matters, see [state](../adapter-patterns.md#state-and-limits).
- More: [long work](../adapter-patterns.md#long-work).
