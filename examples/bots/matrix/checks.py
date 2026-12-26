"""One line for each call of a library: what was asked, and whether the answer was right."""
import sys
import time


class Checks:
    def __init__(self, library):
        self.library, self.passed, self.failed = library, 0, 0

    def run(self, name, call, right=lambda answer: True):
        try:
            answer = call()
            ok = bool(right(answer))
            said = "" if ok else f": {str(answer)[:300]}"
        except Exception as e:  # noqa: BLE001 - the matrix goes on and the line says what broke
            answer, ok, said = None, False, f": {type(e).__name__}: {str(e)[:300]}"
        self.passed, self.failed = self.passed + ok, self.failed + (not ok)
        print(f"{'PASS' if ok else 'FAIL'} {self.library} {name}{said}", flush=True)
        return answer

    def soon(self, name, call, right, seconds=8):
        """The same, asked again until it is right or `seconds` have passed."""
        end = time.time() + seconds
        while time.time() < end:
            try:
                if right(call()):
                    break
            except Exception:  # noqa: BLE001 - the last try below tells it
                pass
            time.sleep(0.5)
        return self.run(name, call, right)

    def end(self):
        print(f"MATRIX {self.library}: {self.passed} passed, {self.failed} failed", flush=True)
        sys.exit(1 if self.failed else 0)
