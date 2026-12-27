type Waiter<T> = {
  resolve: (result: IteratorResult<T>) => void
  reject: (error: unknown) => void
}

export class Queue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Waiter<T>[] = []
  private ended = false
  private hasError = false
  private error: unknown

  push(item: T): void {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve({ value: item, done: false })
    else this.items.push(item)
  }

  end(error?: unknown): void {
    if (this.ended) return
    this.ended = true
    if (error !== undefined) {
      this.hasError = true
      this.error = error
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      if (this.hasError) {
        this.hasError = false
        waiter.reject(this.error)
      } else {
        waiter.resolve({ value: undefined, done: true })
      }
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false })
        }
        if (this.ended) {
          if (this.hasError) {
            this.hasError = false
            return Promise.reject(this.error)
          }
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject })
        })
      },
    }
  }
}
