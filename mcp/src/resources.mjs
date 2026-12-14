/**
 * MCP resources: reference material the host can pull into the context itself, without a tool call. The same
 * texts as describe: one source, so they don't drift apart.
 */

import { TOPICS, describeTopic } from './describe.mjs';

export const STATUSES_URI = 'albato://docs/statuses';

const json = (value) => JSON.stringify(value, null, 2);

const TITLES = {
    statuses: 'Status reference',
    tags: 'Field tags: references to data from previous steps',
    spaces: 'Workspaces and spaces',
    logs: 'Run history: statuses, period, investigation order',
    actions: 'Managing automations: operations, schedule, launch mode',
    build: 'Building: step positions, Branching, branches, conditions',
    mapping: 'Field mapping: value formats and checks',
    connections: 'Connections: link, wizard',
    testing: 'Tests: step by step, samples, automation test run',
    errors: 'Step error handling and common causes',
    limits: 'Tool limits and response truncation',
};

/** Each describe topic as a resource; plus step-data-format and error-handling. */
export const RESOURCES = [
    ...TOPICS.map((topic) => ({
        uri: `albato://docs/${topic}`,
        name: TITLES[topic] ?? topic,
        description: `describe topic "${topic}"`,
        mimeType: 'application/json',
        read: () => json(describeTopic(topic)),
    })),
    {
        uri: 'albato://docs/step-data-format',
        name: 'Step format: structure and field values',
        description: 'The build and mapping topics together',
        mimeType: 'application/json',
        read: () => json({ build: describeTopic('build'), mapping: describeTopic('mapping'), tags: describeTopic('tags') }),
    },
    {
        uri: 'albato://docs/error-handling',
        name: 'Error handling',
        description: 'The errors topic',
        mimeType: 'application/json',
        read: () => json(describeTopic('errors')),
    },
];
