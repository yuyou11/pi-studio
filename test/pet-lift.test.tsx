// @vitest-environment jsdom
import './renderer-dom';
import { render } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';

const { Clawd } = await import('../src/renderer/src/components/composer/Clawd');
const { setApp } = await import('../src/renderer/src/store/app');

beforeEach(() => {
  setApp((s) => {
    s.settings.pet = true;
    s.settings.petSkin = 'clawd';
    s.settings.pets = [];
  });
});

it('lifts to the docked card and animates when its height changes', () => {
  const rect = (top: number) => ({ top }) as DOMRect;
  const { container } = render(
    <>
      <div
        data-pet-perch
        ref={(el) => {
          if (el) el.getBoundingClientRect = () => rect(150);
        }}
      />
      <div
        ref={(el) => {
          if (el) el.getBoundingClientRect = () => rect(200);
        }}
      >
        <Clawd mood="idle" />
      </div>
    </>,
  );
  const track = container.querySelector('.clawd-pos')?.parentElement as HTMLElement;
  expect(track?.className).toContain('transition-[bottom]');
  expect(track.style.bottom).toBe('calc(100% + 50px)');
});
