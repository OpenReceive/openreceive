<?php

/*
 * Records the OpenReceive payments whose customer left the page before they
 * settled. The payment module installs and removes this job.
 */

  #[AllowDynamicProperties]
  class job_openreceive {
    public $id = __CLASS__;
    public $name = 'OpenReceive';
    public $description = 'Records Bitcoin payments whose customer left the page before they settled.';
    public $author = 'OpenReceive';
    public $version = '0.6.14';
    public $website = 'https://openreceive.org';
    public $priority = 0;

    public function process($force, $last_run) {

      if (empty($this->settings['status'])) return;

      require_once FS_DIR_APP . 'ext/openreceive/boot.inc.php';

      if (openreceive_missing()) return;

      try {
        \OpenReceiveLiteCart\Runtime::reconcile();
        echo 'Looked over the waiting payments.' . PHP_EOL;
      } catch (Throwable $e) {
      // One job's failure must not stop the shop's other jobs; the next run tries again
        $message = \OpenReceiveLiteCart\Runtime::errorMessage($e);
        (new \OpenReceiveLiteCart\Logger())->error('The job failed: '. $message);
        echo 'Failed: '. $message . PHP_EOL;
      }
    }

    function settings() {

      return [
        [
          'key' => 'status',
          'default_value' => '1',
          'title' => language::translate(__CLASS__.':title_status', 'Status'),
          'description' => language::translate(__CLASS__.':description_status', 'Enables or disables the module.'),
          'function' => 'toggle("e/d")',
        ],
        [
        // Before the shop's other jobs: LiteCart stops at the first one that fails
          'key' => 'priority',
          'default_value' => '-100',
          'title' => language::translate(__CLASS__.':title_priority', 'Priority'),
          'description' => language::translate(__CLASS__.':description_priority', 'Process this module in the given priority order.'),
          'function' => 'number()',
        ],
      ];
    }
  }
