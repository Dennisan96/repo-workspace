Keep one dispatch record per delivery.

## Retry policy

1. Record a delivery attempt.
2. Retry transient errors.
   - Keep the same delivery ID.

| Result | Action |
| --- | --- |
| Accepted | Mark delivered |
| Timeout | Retry after 30 seconds |

### Dispatch key

```js
const key = `delivery:${id}`;
  queue.send(key);
```

[Delivery record (local evidence)](repo-evidence:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc) · [Public reference](https://example.com/review)

```workspace-diagram
{"id":"delivery","title":"Delivery flow","nodes":[{"id":"api","label":"Events API"},{"id":"worker","label":"Delivery worker"}],"edges":[{"id":"dispatch","from":"api","to":"worker","label":"Queue delivery"}],"layout":{"main_path":["dispatch"]}}
```
