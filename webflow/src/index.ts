#!/usr/bin/env node
/**
 * WebFlow Engine - Declarative Workflows for Complex Website Interactions
 * 
 * The missing piece for AI agent automation. While SessionKeeper handles persistence,
 * WebFlow handles complex multi-step workflows that adapt to different websites.
 * 
 * Features:
 * - YAML-based workflow definitions
 * - Smart element discovery with fuzzy matching
 * - Cross-site workflow adaptation
 * - Integration with SessionKeeper for persistent sessions
 * - Built-in patterns for common tasks (job apps, shopping, etc.)
 * - Robust error handling and recovery
 * - Visual workflow debugging
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { chromium, Browser, BrowserContext, Page, Locator } from 'playwright';
import * as storage from 'node-persist';
import { z } from 'zod';
import * as yaml from 'yaml';
import * as cheerio from 'cheerio';
import fuzzysort from 'fuzzysort';
import { readFile, writeFile, readdir } from 'fs/promises';
import { join, dirname } from 'path';

// Workflow schema validation
const StepSchema = z.object({
  name: z.string(),
  type: z.enum(['navigate', 'click', 'type', 'select', 'wait', 'extract', 'condition', 'loop', 'custom']),
  target: z.string().optional(),
  value: z.string().optional(),
  condition: z.string().optional(),
  timeout: z.number().optional(),
  retry: z.number().optional(),
  fallbacks: z.array(z.string()).optional(),
  metadata: z.record(z.any()).optional(),
});

const WorkflowSchema = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string().optional(),
  variables: z.record(z.any()).optional(),
  steps: z.array(StepSchema),
  patterns: z.record(z.any()).optional(),
  sites: z.record(z.any()).optional(),
});

interface WorkflowContext {
  variables: Record<string, any>;
  currentStep: number;
  sessionId: string;
  workflow: any;
  results: Record<string, any>;
  page?: Page;
  site?: string;
}

interface ElementPattern {
  selectors: string[];
  text?: string[];
  attributes?: Record<string, string[]>;
  position?: 'first' | 'last' | number;
  scoring?: Record<string, number>;
}

class WebFlowEngine {
  private server: Server;
  private browser: Browser | null = null;
  private contexts: Map<string, BrowserContext> = new Map();
  private workflows: Map<string, any> = new Map();
  private workflowContexts: Map<string, WorkflowContext> = new Map();
  private patterns: Map<string, ElementPattern> = new Map();

  constructor() {
    this.server = new Server(
      {
        name: 'webflow-engine',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();
    this.setupErrorHandling();
  }

  private async initStorage(): Promise<void> {
    await storage.init({
      dir: process.env.WEBFLOW_DATA_DIR || './workflow-data',
      stringify: JSON.stringify,
      parse: JSON.parse,
      encoding: 'utf8',
      logging: false,
    });
  }

  private async loadWorkflows(): Promise<void> {
    try {
      const workflowDir = process.env.WEBFLOW_WORKFLOWS_DIR || './workflows';
      const files = await readdir(workflowDir).catch(() => []);
      
      for (const file of files) {
        if (file.endsWith('.yaml') || file.endsWith('.yml')) {
          try {
            const content = await readFile(join(workflowDir, file), 'utf8');
            const workflow = yaml.parse(content);
            const validated = WorkflowSchema.parse(workflow);
            this.workflows.set(validated.name, validated);
          } catch (error) {
            console.warn(`Failed to load workflow ${file}:`, error);
          }
        }
      }
    } catch (error) {
      console.warn('No workflows directory found, using built-in workflows only');
    }
    
    // Load built-in workflows
    this.loadBuiltinWorkflows();
  }

  private loadBuiltinWorkflows(): void {
    // Built-in job application workflow
    const jobApplicationWorkflow = {
      name: 'job-application',
      description: 'Apply to jobs on various job sites',
      version: '1.0.0',
      variables: {
        resume_file: '',
        cover_letter_template: '',
        personal_info: {}
      },
      steps: [
        {
          name: 'search_jobs',
          type: 'navigate',
          target: '{job_site_url}',
        },
        {
          name: 'enter_search_terms',
          type: 'type',
          target: 'job_search_input',
          value: '{search_query}',
        },
        {
          name: 'apply_filters',
          type: 'click',
          target: 'filter_button',
        },
        {
          name: 'find_job_listings',
          type: 'extract',
          target: 'job_listing_container',
        },
        {
          name: 'apply_to_jobs',
          type: 'loop',
          condition: 'job_listings.length > 0',
          steps: [
            {
              name: 'click_job',
              type: 'click',
              target: 'job_link',
            },
            {
              name: 'click_apply',
              type: 'click',
              target: 'apply_button',
            },
            {
              name: 'fill_application',
              type: 'custom',
              target: 'application_form',
            },
          ],
        },
      ],
      patterns: {
        job_search_input: {
          selectors: [
            'input[placeholder*="job"]',
            'input[placeholder*="search"]',
            'input[name*="query"]',
            '#search-input',
            '.search-input',
          ],
          text: ['search', 'job', 'position', 'role'],
        },
        apply_button: {
          selectors: [
            'button[data-action*="apply"]',
            'a[href*="apply"]',
            '.apply-button',
          ],
          text: ['apply', 'apply now', 'submit application'],
        },
        job_listing_container: {
          selectors: [
            '.job-listing',
            '.job-card',
            '[data-testid*="job"]',
            '.search-result',
          ],
        },
      },
    };

    this.workflows.set('job-application', jobApplicationWorkflow);

    // Built-in apartment search workflow
    const apartmentSearchWorkflow = {
      name: 'apartment-search',
      description: 'Search for apartments and schedule viewings',
      version: '1.0.0',
      variables: {
        budget: 0,
        location: '',
        requirements: {}
      },
      steps: [
        {
          name: 'navigate_to_site',
          type: 'navigate',
          target: '{rental_site_url}',
        },
        {
          name: 'enter_location',
          type: 'type',
          target: 'location_input',
          value: '{location}',
        },
        {
          name: 'set_budget',
          type: 'select',
          target: 'price_filter',
          value: '{budget}',
        },
        {
          name: 'search_apartments',
          type: 'click',
          target: 'search_button',
        },
        {
          name: 'extract_listings',
          type: 'extract',
          target: 'apartment_listing',
        },
        {
          name: 'contact_landlords',
          type: 'loop',
          condition: 'listings.length > 0',
          steps: [
            {
              name: 'open_listing',
              type: 'click',
              target: 'listing_link',
            },
            {
              name: 'send_inquiry',
              type: 'custom',
              target: 'contact_form',
            },
          ],
        },
      ],
      patterns: {
        location_input: {
          selectors: [
            'input[placeholder*="location"]',
            'input[placeholder*="address"]',
            'input[name*="location"]',
            '#location',
          ],
        },
        price_filter: {
          selectors: [
            'select[name*="price"]',
            'select[name*="budget"]',
            '.price-filter',
          ],
        },
        apartment_listing: {
          selectors: [
            '.listing',
            '.apartment',
            '.property',
            '[data-testid*="listing"]',
          ],
        },
      },
    };

    this.workflows.set('apartment-search', apartmentSearchWorkflow);
  }

  private async getBrowser(): Promise<Browser> {
    if (!this.browser) {
      this.browser = await chromium.launch({
        headless: process.env.WEBFLOW_HEADLESS !== 'false',
        args: [
          '--no-first-run',
          '--no-sandbox',
          '--disable-blink-features=AutomationControlled',
        ],
      });
    }
    return this.browser;
  }

  private async getOrCreateContext(sessionId: string): Promise<BrowserContext> {
    if (this.contexts.has(sessionId)) {
      return this.contexts.get(sessionId)!;
    }

    const browser = await this.getBrowser();
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    });

    this.contexts.set(sessionId, context);
    return context;
  }

  private async findElement(page: Page, pattern: ElementPattern, context: WorkflowContext): Promise<Locator | null> {
    const { selectors, text, attributes, position = 'first' } = pattern;
    
    // Try direct CSS selectors first
    for (const selector of selectors) {
      try {
        const elements = page.locator(selector);
        const count = await elements.count();
        
        if (count > 0) {
          let targetIndex = 0;
          if (position === 'last') {
            targetIndex = count - 1;
          } else if (typeof position === 'number') {
            targetIndex = Math.min(position, count - 1);
          }
          
          const element = elements.nth(targetIndex);
          
          // Verify element is visible and interactable
          if (await element.isVisible()) {
            return element;
          }
        }
      } catch (error) {
        // Continue to next selector
      }
    }

    // Fallback: use text-based search
    if (text && text.length > 0) {
      const content = await page.content();
      const $ = cheerio.load(content);
      
      for (const searchText of text) {
        const elements = $('*').filter((_, el) => {
          const elementText = $(el).text().toLowerCase();
          return elementText.includes(searchText.toLowerCase());
        });
        
        if (elements.length > 0) {
          const selector = this.generateSelectorFromElement(elements.first()[0]);
          if (selector) {
            try {
              const locator = page.locator(selector);
              if (await locator.isVisible()) {
                return locator;
              }
            } catch (error) {
              // Continue searching
            }
          }
        }
      }
    }

    // Advanced: AI-powered element discovery using page structure analysis
    return await this.smartElementDiscovery(page, pattern, context);
  }

  private generateSelectorFromElement(element: any): string | null {
    if (!element) return null;
    
    // Generate a unique selector for the element
    const tagName = element.tagName?.toLowerCase();
    const id = element.attribs?.id;
    const className = element.attribs?.class;
    
    if (id) {
      return `#${id}`;
    }
    
    if (className) {
      const classes = className.split(' ').filter((c: string) => c.trim()).slice(0, 2);
      if (classes.length > 0) {
        return `${tagName}.${classes.join('.')}`;
      }
    }
    
    return tagName;
  }

  private async smartElementDiscovery(page: Page, pattern: ElementPattern, context: WorkflowContext): Promise<Locator | null> {
    // Use ML/AI-style heuristics to find elements
    const content = await page.content();
    const $ = cheerio.load(content);
    
    // Score all interactive elements based on multiple factors
    const candidates: Array<{ element: any; score: number; selector: string }> = [];
    
    $('input, button, select, a, [role="button"], [onclick]').each((_, element) => {
      const $el = $(element);
      const text = $el.text().trim().toLowerCase();
      const placeholder = $el.attr('placeholder')?.toLowerCase() || '';
      const name = $el.attr('name')?.toLowerCase() || '';
      const id = $el.attr('id')?.toLowerCase() || '';
      const className = $el.attr('class')?.toLowerCase() || '';
      
      let score = 0;
      
      // Score based on text content
      if (pattern.text) {
        for (const searchText of pattern.text) {
          if (text.includes(searchText.toLowerCase())) score += 10;
          if (placeholder.includes(searchText.toLowerCase())) score += 8;
          if (name.includes(searchText.toLowerCase())) score += 6;
          if (id.includes(searchText.toLowerCase())) score += 6;
          if (className.includes(searchText.toLowerCase())) score += 4;
        }
      }
      
      // Boost score for visible, interactable elements
      if ($el.is(':visible')) score += 5;
      if ($el.is('input, button, select, a')) score += 3;
      
      const selector = this.generateSelectorFromElement(element);
      if (selector && score > 0) {
        candidates.push({ element, score, selector });
      }
    });
    
    // Sort by score and try the highest-scoring candidates
    candidates.sort((a, b) => b.score - a.score);
    
    for (const candidate of candidates.slice(0, 5)) {
      try {
        const locator = page.locator(candidate.selector);
        if (await locator.isVisible()) {
          return locator;
        }
      } catch (error) {
        // Continue to next candidate
      }
    }
    
    return null;
  }

  private async executeWorkflowStep(step: any, context: WorkflowContext): Promise<any> {
    const { page } = context;
    if (!page) throw new Error('No page available in context');
    
    const { type, target, value, timeout = 30000, retry = 3 } = step;
    
    let result = null;
    let lastError = null;
    
    for (let attempt = 0; attempt < retry; attempt++) {
      try {
        switch (type) {
          case 'navigate':
            const url = this.interpolateValue(target, context);
            await page.goto(url, { waitUntil: 'networkidle', timeout });
            result = { url };
            break;
            
          case 'click':
            const clickElement = await this.findElementByTarget(target, context);
            if (clickElement) {
              await clickElement.click({ timeout });
              result = { clicked: true };
            }
            break;
            
          case 'type':
            const typeElement = await this.findElementByTarget(target, context);
            const typeValue = this.interpolateValue(value, context);
            if (typeElement && typeValue) {
              await typeElement.fill(typeValue, { timeout });
              result = { typed: typeValue };
            }
            break;
            
          case 'select':
            const selectElement = await this.findElementByTarget(target, context);
            const selectValue = this.interpolateValue(value, context);
            if (selectElement && selectValue) {
              await selectElement.selectOption(selectValue, { timeout });
              result = { selected: selectValue };
            }
            break;
            
          case 'wait':
            if (target) {
              const waitElement = await this.findElementByTarget(target, context);
              if (waitElement) {
                await waitElement.waitFor({ state: 'visible', timeout });
              }
            } else {
              await page.waitForTimeout(parseInt(value || '1000'));
            }
            result = { waited: true };
            break;
            
          case 'extract':
            result = await this.extractData(target, context);
            break;
            
          case 'condition':
            result = await this.evaluateCondition(step.condition, context);
            break;
            
          case 'loop':
            result = await this.executeLoop(step, context);
            break;
            
          case 'custom':
            result = await this.executeCustomStep(step, context);
            break;
            
          default:
            throw new Error(`Unknown step type: ${type}`);
        }
        
        // If we got here, the step succeeded
        break;
        
      } catch (error) {
        lastError = error;
        if (attempt < retry - 1) {
          // Wait before retrying
          await page.waitForTimeout(1000 * (attempt + 1));
        }
      }
    }
    
    if (result === null && lastError) {
      throw lastError;
    }
    
    return result;
  }

  private async findElementByTarget(target: string, context: WorkflowContext): Promise<Locator | null> {
    const { page, workflow } = context;
    if (!page) return null;
    
    // Check if target is a pattern name
    const pattern = workflow.patterns?.[target];
    if (pattern) {
      return await this.findElement(page, pattern, context);
    }
    
    // Treat as CSS selector
    try {
      const locator = page.locator(target);
      if (await locator.isVisible()) {
        return locator;
      }
    } catch (error) {
      // Fallback to text search
    }
    
    return null;
  }

  private interpolateValue(value: string | undefined, context: WorkflowContext): string {
    if (!value) return '';
    
    return value.replace(/\{([^}]+)\}/g, (match, key) => {
      return context.variables[key] || match;
    });
  }

  private async extractData(target: string, context: WorkflowContext): Promise<any> {
    const { page } = context;
    if (!page) return null;
    
    const elements = await this.findElementByTarget(target, context);
    if (!elements) return null;
    
    // Extract various types of data
    const results = [];
    const count = await elements.count();
    
    for (let i = 0; i < count; i++) {
      const element = elements.nth(i);
      const text = await element.textContent();
      const href = await element.getAttribute('href');
      const src = await element.getAttribute('src');
      
      results.push({
        text: text?.trim(),
        href,
        src,
        index: i,
      });
    }
    
    return results;
  }

  private async evaluateCondition(condition: string | undefined, context: WorkflowContext): Promise<boolean> {
    if (!condition) return true;
    
    // Simple condition evaluation (can be extended with a proper expression parser)
    const interpolated = this.interpolateValue(condition, context);
    
    // Basic boolean conditions
    if (interpolated === 'true') return true;
    if (interpolated === 'false') return false;
    
    // Array length conditions
    const lengthMatch = interpolated.match(/(\w+)\.length\s*>\s*(\d+)/);
    if (lengthMatch) {
      const arrayName = lengthMatch[1];
      const minLength = parseInt(lengthMatch[2]);
      const array = context.results[arrayName];
      return Array.isArray(array) && array.length > minLength;
    }
    
    return false;
  }

  private async executeLoop(step: any, context: WorkflowContext): Promise<any> {
    const results = [];
    const maxIterations = step.maxIterations || 100;
    
    for (let i = 0; i < maxIterations; i++) {
      // Check loop condition
      const shouldContinue = await this.evaluateCondition(step.condition, context);
      if (!shouldContinue) break;
      
      // Execute loop steps
      const iterationResults = [];
      for (const subStep of step.steps || []) {
        const stepResult = await this.executeWorkflowStep(subStep, context);
        iterationResults.push(stepResult);
      }
      
      results.push(iterationResults);
    }
    
    return results;
  }

  private async executeCustomStep(step: any, context: WorkflowContext): Promise<any> {
    // Custom step handlers for complex operations
    const { name, target } = step;
    
    switch (name) {
      case 'fill_application':
        return await this.fillJobApplication(context);
        
      case 'send_inquiry':
        return await this.sendApartmentInquiry(context);
        
      default:
        throw new Error(`Unknown custom step: ${name}`);
    }
  }

  private async fillJobApplication(context: WorkflowContext): Promise<any> {
    // Intelligent form filling for job applications
    const { page } = context;
    if (!page) return null;
    
    const personalInfo = context.variables.personal_info || {};
    
    // Find and fill common form fields
    const fieldMappings = [
      { pattern: 'input[name*="name"], input[placeholder*="name"]', value: personalInfo.fullName },
      { pattern: 'input[type="email"], input[name*="email"]', value: personalInfo.email },
      { pattern: 'input[type="tel"], input[name*="phone"]', value: personalInfo.phone },
      { pattern: 'textarea[name*="cover"], textarea[placeholder*="cover"]', value: context.variables.cover_letter_template },
    ];
    
    for (const mapping of fieldMappings) {
      if (mapping.value) {
        try {
          const element = page.locator(mapping.pattern);
          if (await element.isVisible()) {
            await element.fill(mapping.value);
          }
        } catch (error) {
          // Continue with other fields
        }
      }
    }
    
    // Handle file uploads if resume is provided
    if (context.variables.resume_file) {
      try {
        const fileInput = page.locator('input[type="file"]');
        if (await fileInput.isVisible()) {
          await fileInput.setInputFiles(context.variables.resume_file);
        }
      } catch (error) {
        // File upload failed
      }
    }
    
    return { status: 'application_filled' };
  }

  private async sendApartmentInquiry(context: WorkflowContext): Promise<any> {
    // Intelligent apartment inquiry sending
    const { page } = context;
    if (!page) return null;
    
    const personalInfo = context.variables.personal_info || {};
    const requirements = context.variables.requirements || {};
    
    // Generate inquiry message
    const inquiryTemplate = `Hello,

I'm interested in this property. Here are my details:
- Name: ${personalInfo.fullName || '[Name]'}
- Budget: €${context.variables.budget || '[Budget]'}
- Move-in date: ${requirements.moveInDate || 'Flexible'}

Could we schedule a viewing?

Best regards,
${personalInfo.fullName || '[Name]'}`;
    
    // Find and fill contact form
    try {
      const messageField = page.locator('textarea, input[name*="message"], input[name*="inquiry"]');
      if (await messageField.isVisible()) {
        await messageField.fill(inquiryTemplate);
      }
      
      const nameField = page.locator('input[name*="name"], input[placeholder*="name"]');
      if (await nameField.isVisible()) {
        await nameField.fill(personalInfo.fullName || '');
      }
      
      const emailField = page.locator('input[type="email"], input[name*="email"]');
      if (await emailField.isVisible()) {
        await emailField.fill(personalInfo.email || '');
      }
      
      const submitButton = page.locator('button[type="submit"], input[type="submit"], button:has-text("send")');
      if (await submitButton.isVisible()) {
        await submitButton.click();
      }
      
    } catch (error: any) {
      return { status: 'inquiry_failed', error: error.message };
    }
    
    return { status: 'inquiry_sent' };
  }

  private setupToolHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'workflow_list',
          description: 'List all available workflows',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'workflow_run',
          description: 'Execute a workflow with given parameters',
          inputSchema: {
            type: 'object',
            properties: {
              workflowName: { type: 'string', description: 'Name of the workflow to run' },
              sessionId: { type: 'string', description: 'Session ID for browser context' },
              variables: { type: 'object', description: 'Variables to pass to the workflow' },
              stepByStep: { type: 'boolean', description: 'Execute step by step with confirmation' },
            },
            required: ['workflowName', 'sessionId'],
          },
        },
        {
          name: 'workflow_step',
          description: 'Execute a single step of a running workflow',
          inputSchema: {
            type: 'object',
            properties: {
              contextId: { type: 'string', description: 'Workflow context ID' },
              action: { type: 'string', enum: ['next', 'retry', 'skip', 'abort'] },
            },
            required: ['contextId', 'action'],
          },
        },
        {
          name: 'workflow_status',
          description: 'Get status of a running workflow',
          inputSchema: {
            type: 'object',
            properties: {
              contextId: { type: 'string', description: 'Workflow context ID' },
            },
            required: ['contextId'],
          },
        },
        {
          name: 'workflow_create',
          description: 'Create a new workflow from YAML definition',
          inputSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Workflow name' },
              yaml: { type: 'string', description: 'YAML workflow definition' },
            },
            required: ['name', 'yaml'],
          },
        },
        {
          name: 'pattern_discover',
          description: 'Discover element patterns on a page for workflow creation',
          inputSchema: {
            type: 'object',
            properties: {
              sessionId: { type: 'string', description: 'Session ID' },
              url: { type: 'string', description: 'URL to analyze' },
              intent: { type: 'string', description: 'What you want to do (e.g., "find search box", "find apply button")' },
            },
            required: ['sessionId', 'url', 'intent'],
          },
        },
      ],
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        switch (request.params.name) {
          case 'workflow_list':
            return await this.handleWorkflowList(request.params.arguments);
          case 'workflow_run':
            return await this.handleWorkflowRun(request.params.arguments);
          case 'workflow_step':
            return await this.handleWorkflowStep(request.params.arguments);
          case 'workflow_status':
            return await this.handleWorkflowStatus(request.params.arguments);
          case 'workflow_create':
            return await this.handleWorkflowCreate(request.params.arguments);
          case 'pattern_discover':
            return await this.handlePatternDiscover(request.params.arguments);
          default:
            throw new Error(`Unknown tool: ${request.params.name}`);
        }
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error.message}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  private async handleWorkflowList(args: any) {
    const workflowNames = Array.from(this.workflows.keys());
    const workflowDetails = workflowNames.map(name => {
      const workflow = this.workflows.get(name);
      return {
        name,
        description: workflow?.description,
        steps: workflow?.steps?.length || 0,
      };
    });

    return {
      content: [
        {
          type: 'text',
          text: `Available workflows:\n${workflowDetails.map(w => `• ${w.name}: ${w.description} (${w.steps} steps)`).join('\n')}`,
        },
      ],
    };
  }

  private async handleWorkflowRun(args: any) {
    const { workflowName, sessionId, variables = {}, stepByStep = false } = args;
    
    const workflow = this.workflows.get(workflowName);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowName}`);
    }
    
    const context = await this.getOrCreateContext(sessionId);
    const page = context.pages()[0] || await context.newPage();
    
    const contextId = `${sessionId}_${workflowName}_${Date.now()}`;
    const workflowContext: WorkflowContext = {
      variables,
      currentStep: 0,
      sessionId,
      workflow,
      results: {},
      page,
    };
    
    this.workflowContexts.set(contextId, workflowContext);
    
    if (stepByStep) {
      return {
        content: [
          {
            type: 'text',
            text: `Workflow ${workflowName} prepared for step-by-step execution. Context ID: ${contextId}\nUse workflow_step with action="next" to proceed.`,
          },
        ],
      };
    }
    
    // Execute the entire workflow
    const results = [];
    for (let i = 0; i < workflow.steps.length; i++) {
      workflowContext.currentStep = i;
      try {
        const stepResult = await this.executeWorkflowStep(workflow.steps[i], workflowContext);
        workflowContext.results[workflow.steps[i].name] = stepResult;
        results.push({ step: workflow.steps[i].name, result: stepResult });
      } catch (error: any) {
        results.push({ step: workflow.steps[i].name, error: error.message });
        break;
      }
    }
    
    // Cleanup context
    this.workflowContexts.delete(contextId);
    
    return {
      content: [
        {
          type: 'text',
          text: `Workflow ${workflowName} completed. Results:\n${JSON.stringify(results, null, 2)}`,
        },
      ],
    };
  }

  private async handleWorkflowStep(args: any) {
    const { contextId, action } = args;
    
    const context = this.workflowContexts.get(contextId);
    if (!context) {
      throw new Error(`Workflow context not found: ${contextId}`);
    }
    
    const { workflow } = context;
    const currentStep = workflow.steps[context.currentStep];
    
    if (!currentStep) {
      return {
        content: [
          {
            type: 'text',
            text: `Workflow completed. No more steps.`,
          },
        ],
      };
    }
    
    switch (action) {
      case 'next':
        try {
          const stepResult = await this.executeWorkflowStep(currentStep, context);
          context.results[currentStep.name] = stepResult;
          context.currentStep++;
          
          const nextStep = workflow.steps[context.currentStep];
          const statusText = nextStep
            ? `Step "${currentStep.name}" completed. Next: "${nextStep.name}"`
            : `Step "${currentStep.name}" completed. Workflow finished.`;
          
          return {
            content: [
              {
                type: 'text',
                text: `${statusText}\nResult: ${JSON.stringify(stepResult, null, 2)}`,
              },
            ],
          };
        } catch (error: any) {
          return {
            content: [
              {
                type: 'text',
                text: `Step "${currentStep.name}" failed: ${error.message}`,
              },
            ],
          };
        }
        
      case 'skip':
        context.currentStep++;
        const nextStep = workflow.steps[context.currentStep];
        return {
          content: [
            {
              type: 'text',
              text: `Skipped "${currentStep.name}". ${nextStep ? `Next: "${nextStep.name}"` : 'Workflow finished.'}`,
            },
          ],
        };
        
      case 'abort':
        this.workflowContexts.delete(contextId);
        return {
          content: [
            {
              type: 'text',
              text: `Workflow aborted at step "${currentStep.name}".`,
            },
          ],
        };
        
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  private async handleWorkflowStatus(args: any) {
    const { contextId } = args;
    
    const context = this.workflowContexts.get(contextId);
    if (!context) {
      throw new Error(`Workflow context not found: ${contextId}`);
    }
    
    const { workflow, currentStep, results } = context;
    const totalSteps = workflow.steps.length;
    const currentStepName = workflow.steps[currentStep]?.name || 'Completed';
    
    return {
      content: [
        {
          type: 'text',
          text: `Workflow: ${workflow.name}\nProgress: ${currentStep}/${totalSteps} steps\nCurrent: ${currentStepName}\nCompleted steps: ${Object.keys(results).join(', ')}`,
        },
      ],
    };
  }

  private async handleWorkflowCreate(args: any) {
    const { name, yaml: yamlContent } = args;
    
    try {
      const workflow = yaml.parse(yamlContent);
      const validated = WorkflowSchema.parse(workflow);
      validated.name = name; // Override name from parameter
      
      this.workflows.set(name, validated);
      
      // Save to file if workflows directory exists
      try {
        const workflowDir = process.env.WEBFLOW_WORKFLOWS_DIR || './workflows';
        await writeFile(join(workflowDir, `${name}.yaml`), yamlContent, 'utf8');
      } catch (error) {
        // Couldn't save to file, but workflow is still loaded in memory
      }
      
      return {
        content: [
          {
            type: 'text',
            text: `Workflow "${name}" created successfully with ${validated.steps.length} steps.`,
          },
        ],
      };
    } catch (error: any) {
      throw new Error(`Invalid workflow YAML: ${error.message}`);
    }
  }

  private async handlePatternDiscover(args: any) {
    const { sessionId, url, intent } = args;
    
    const context = await this.getOrCreateContext(sessionId);
    const page = context.pages()[0] || await context.newPage();
    
    await page.goto(url, { waitUntil: 'networkidle' });
    
    // Analyze page structure and suggest patterns based on intent
    const content = await page.content();
    const $ = cheerio.load(content);
    
    const suggestions = this.analyzePageForIntent(intent, $);
    
    return {
      content: [
        {
          type: 'text',
          text: `Pattern discovery for "${intent}" on ${url}:\n\n${JSON.stringify(suggestions, null, 2)}`,
        },
      ],
    };
  }

  private analyzePageForIntent(intent: string, $: cheerio.CheerioAPI): any {
    const suggestions: any = {
      intent,
      patterns: [],
    };
    
    // Intent-based pattern discovery
    const intentLower = intent.toLowerCase();
    
    if (intentLower.includes('search')) {
      $('input[type="text"], input[type="search"], input[placeholder*="search"]').each((_, el) => {
        const $el = $(el);
        suggestions.patterns.push({
          name: 'search_input',
          selectors: [this.generateSelectorFromElement(el)],
          text: ['search'],
          attributes: {
            placeholder: [$el.attr('placeholder') || ''],
            name: [$el.attr('name') || ''],
          },
        });
      });
    }
    
    if (intentLower.includes('button') || intentLower.includes('click')) {
      $('button, input[type="button"], input[type="submit"], a').each((_, el) => {
        const $el = $(el);
        const text = $el.text().trim().toLowerCase();
        
        if (text.includes(intentLower.replace('find ', '').replace(' button', ''))) {
          suggestions.patterns.push({
            name: `${intentLower.replace(/\s+/g, '_')}_button`,
            selectors: [this.generateSelectorFromElement(el)],
            text: [text],
          });
        }
      });
    }
    
    if (intentLower.includes('form')) {
      $('form').each((_, el) => {
        const $form = $(el);
        const inputs = $form.find('input, select, textarea').map((_, input) => {
          const $input = $(input);
          return {
            type: $input.attr('type') || $input[0].tagName.toLowerCase(),
            name: $input.attr('name'),
            placeholder: $input.attr('placeholder'),
            selector: this.generateSelectorFromElement(input),
          };
        }).get();
        
        suggestions.patterns.push({
          name: 'form_pattern',
          selector: this.generateSelectorFromElement(el),
          inputs,
        });
      });
    }
    
    return suggestions;
  }

  private setupErrorHandling(): void {
    this.server.onerror = (error) => {
      console.error('[MCP Error]', error);
    };

    process.on('SIGINT', async () => {
      console.log('Shutting down WebFlow Engine...');
      
      for (const context of this.contexts.values()) {
        await context.close();
      }
      
      if (this.browser) {
        await this.browser.close();
      }
      
      process.exit(0);
    });
  }

  async run(): Promise<void> {
    await this.initStorage();
    await this.loadWorkflows();
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.log('WebFlow Engine MCP server running on stdio');
  }
}

const webFlowEngine = new WebFlowEngine();
webFlowEngine.run().catch(console.error);