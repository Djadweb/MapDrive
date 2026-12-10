export interface InputState {
  accelerate: boolean;
  brake: boolean;
  left: boolean;
  right: boolean;
  handbrake: boolean;
}

export class Input {
  state: InputState = {
    accelerate: false,
    brake: false,
    left: false,
    right: false,
    handbrake: false,
  };

  /** Called on the first real user input (for audio unlock). */
  onFirstInput: (() => void) | null = null;
  private firstFired = false;

  private onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    this.fireFirst();
    switch (e.key) {
      case 'ArrowUp':
      case 'w':
      case 'W':
        this.state.accelerate = true;
        e.preventDefault();
        break;
      case 'ArrowDown':
      case 's':
      case 'S':
        this.state.brake = true;
        e.preventDefault();
        break;
      case 'ArrowLeft':
      case 'a':
      case 'A':
        this.state.left = true;
        e.preventDefault();
        break;
      case 'ArrowRight':
      case 'd':
      case 'D':
        this.state.right = true;
        e.preventDefault();
        break;
      case ' ':
        this.state.handbrake = true;
        e.preventDefault();
        break;
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowUp':
      case 'w':
      case 'W':
        this.state.accelerate = false;
        break;
      case 'ArrowDown':
      case 's':
      case 'S':
        this.state.brake = false;
        break;
      case 'ArrowLeft':
      case 'a':
      case 'A':
        this.state.left = false;
        break;
      case 'ArrowRight':
      case 'd':
      case 'D':
        this.state.right = false;
        break;
      case ' ':
        this.state.handbrake = false;
        break;
    }
  };

  private onBlur = () => {
    this.state.accelerate = false;
    this.state.brake = false;
    this.state.left = false;
    this.state.right = false;
    this.state.handbrake = false;
  };

  private fireFirst() {
    if (this.firstFired) return;
    this.firstFired = true;
    this.onFirstInput?.();
  }

  attach() {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  /** steer: -1 left, +1 right (clockwise from above, heading-positive). */
  get steer(): number {
    return (this.state.right ? 1 : 0) - (this.state.left ? 1 : 0);
  }

  /** Bind an on-screen button while pressed. */
  bindHold(el: HTMLElement, set: (down: boolean) => void) {
    const down = (e: Event) => {
      e.preventDefault();
      this.fireFirst();
      set(true);
      el.classList.add('pressed');
    };
    const up = (e: Event) => {
      e.preventDefault();
      set(false);
      el.classList.remove('pressed');
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }
}
