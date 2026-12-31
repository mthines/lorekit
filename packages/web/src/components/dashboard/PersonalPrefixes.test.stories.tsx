import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { expect, fireEvent, fn, userEvent, waitFor, within, type Mock } from 'storybook/test';

import { PersonalPrefixes, type PersonalPrefixesProps } from './PersonalPrefixes';

/** Holds the saved list, as `OrganizationManager` does after a successful save. */
function Harness({ prefixes, onSave, scope }: PersonalPrefixesProps) {
  const [saved, setSaved] = useState(prefixes);
  return (
    <div style={{ width: 343 }}>
      <PersonalPrefixes
        scope={scope}
        prefixes={saved}
        onSave={async (next) => {
          const failure = await onSave(next);
          if (!failure) setSaved(next);
          return failure;
        }}
      />
    </div>
  );
}

const meta: Meta<typeof PersonalPrefixes> = {
  title: 'Dashboard/PersonalPrefixes/Tests',
  component: PersonalPrefixes,
  tags: ['test'],
  parameters: { chromatic: { disableSnapshot: true }, layout: 'padded' },
  render: (args) => <Harness {...args} />,
  args: { scope: 'project::acme', prefixes: [], onSave: fn(async () => null) },
};

export default meta;
type Story = StoryObj<typeof PersonalPrefixes>;

const open = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await userEvent.click(canvas.getByRole('button', { name: /keep keys personal in project::acme/i }));
  return canvas;
};

export const AddsAndRemovesByKeyboard: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole('textbox')).not.toBeInTheDocument();

    canvas.getByRole('button', { name: /keep keys personal/i }).focus();
    await userEvent.keyboard('{Enter}');
    await expect(canvas.getByRole('textbox', { name: 'Personal key prefix' })).toHaveFocus();
    await userEvent.keyboard('  user::  {Enter}');
    await waitFor(() => expect(args.onSave).toHaveBeenLastCalledWith(['user::']));
    await expect(await canvas.findByText('user::')).toBeVisible();
    await expect(canvas.getByRole('textbox')).toHaveValue('');

    const remove = canvas.getByRole('button', { name: 'Remove personal prefix user:: from project::acme' });
    remove.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(args.onSave).toHaveBeenLastCalledWith([]));
    await waitFor(() => expect(canvas.queryByText('user::')).not.toBeInTheDocument());
  },
};

export const RefusesBadInputWithoutSaving: Story = {
  args: { prefixes: ['user::'] },
  play: async ({ args, canvasElement }) => {
    const canvas = await open(canvasElement);
    const input = canvas.getByRole('textbox');
    const add = canvas.getByRole('button', { name: 'Add' });
    for (const [value, message] of [
      ['   ', /enter the start of a key/i],
      ['a'.repeat(201), /at most 200 characters/i],
      ['user::', /already in the list/i],
    ] as const) {
      fireEvent.change(input, { target: { value } });
      await userEvent.click(add);
      await expect(canvas.getByRole('alert')).toHaveTextContent(message);
      await expect(input).toHaveValue(value);
    }
    await expect(args.onSave).not.toHaveBeenCalled();
  },
};

export const KeepsTheValueAfterAFailureAndRetries: Story = {
  play: async ({ args, canvasElement }) => {
    // Set here: Storybook resets mocks before each story.
    (args.onSave as Mock).mockResolvedValueOnce('Only admins and owners can manage shared scopes.');
    const canvas = await open(canvasElement);
    const input = canvas.getByRole('textbox');
    await userEvent.type(input, 'user::{Enter}');
    await expect(await canvas.findByRole('alert')).toHaveTextContent('Only admins and owners');
    await expect(input).toHaveValue('user::');
    await userEvent.click(canvas.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(input).toHaveValue(''));
    await expect(args.onSave).toHaveBeenCalledTimes(2);
  },
};

export const SendsOneRequestForADoubleSubmit: Story = {
  args: { onSave: fn(() => new Promise<string | null>(() => undefined)) },
  play: async ({ args, canvasElement }) => {
    const canvas = await open(canvasElement);
    const input = canvas.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'user::' } });
    const form = input.closest('form') as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await expect(args.onSave).toHaveBeenCalledTimes(1);
  },
};

export const WrapsALongPrefix: Story = {
  args: { prefixes: [`user::${'long'.repeat(48)}`] },
  play: async ({ canvasElement }) => {
    await open(canvasElement);
    const box = canvasElement.querySelector('ul') as HTMLElement;
    await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    await expect(box.clientWidth).toBeLessThanOrEqual(343);
  },
};
