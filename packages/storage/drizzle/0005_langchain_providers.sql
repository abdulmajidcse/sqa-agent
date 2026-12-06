UPDATE `provider_configs` SET `type` = 'anthropic' WHERE `type` IN ('anthropic_compatible', 'langchain_anthropic');--> statement-breakpoint
UPDATE `provider_configs` SET `type` = 'openai' WHERE `type` IN ('openai_responses', 'langchain_openai');--> statement-breakpoint
UPDATE `provider_configs` SET `type` = 'openrouter' WHERE `type` IN ('openai_compatible', 'langchain_openrouter');--> statement-breakpoint
UPDATE `provider_configs` SET `display_name` = trim(replace(`display_name`, '(LangChain)', '')) WHERE `display_name` LIKE '%(LangChain)%';--> statement-breakpoint
UPDATE `test_runs` SET `provider_label` = replace(`provider_label`, ' (LangChain)', '') WHERE `provider_label` LIKE '%(LangChain)%';
